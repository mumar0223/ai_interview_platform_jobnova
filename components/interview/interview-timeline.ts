"use client";

import {
  ATTRIBUTES,
  type CodeReviewUpdate,
  type CodingProblem,
  type InterviewStage,
  STAGES,
  TOPICS,
} from "@jobnova/shared";
import { setupTextStream } from "@livekit/components-core";
import { useRoomContext } from "@livekit/components-react";
import { type Participant, ParticipantEvent, ParticipantKind, type Room, RoomEvent } from "livekit-client";
import { useMemo, useSyncExternalStore } from "react";
import { config as rxjsConfig } from "rxjs";

/**
 * Leaving mid-sentence is normal: when the room disconnects, livekit-client ends every text
 * stream still arriving (the interviewer's live transcript) with a DataStreamError
 * "AbnormalEnd". LiveKit's transcript helper reads those streams through rxjs without an error
 * handler, so rxjs reported it as unhandled and Next.js showed a runtime error. Drop exactly
 * that error; everything else is still reported.
 */
function isStreamCutByDisconnect(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === "DataStreamError" &&
    /disconnected in the middle of receiving/i.test(error.message)
  );
}
if (typeof window !== "undefined") {
  const previous = rxjsConfig.onUnhandledError;
  rxjsConfig.onUnhandledError = (error: unknown) => {
    if (isStreamCutByDisconnect(error)) return;
    if (previous) previous(error);
    else
      setTimeout(() => {
        throw error;
      });
  };
}

/**
 * Skip segments with no real words: empty or punctuation-only ("..."), and the placeholders
 * Gemini sometimes emits as text instead of speaking: "<no speech>{pause}", "(No speech detected)",
 * "<!-- Empty".
 */
function isRealSpeech(text: string): boolean {
  const stripped = text.replace(
    /<!--[\s\S]*?(-->|$)|<[^>]*>|\{[^}]*\}|\([^)]*no speech[^)]*\)|\[[^\]]*no speech[^\]]*\]/gi,
    "",
  );
  if (/^\W*no speech( detected)?\W*$/i.test(stripped)) return false;
  return /[\p{L}\p{N}]/u.test(stripped);
}

export type StageMark = { stage: InterviewStage; at: number; durationSec: number };
export type Segment = { id: string; fromCandidate: boolean; text: string; at: number };

export type Timeline = {
  stages: StageMark[];
  ended: boolean;
  problem: { problem: CodingProblem; at: number } | null;
  segments: Segment[];
  /** Latest review status per code submission id. */
  reviews: Record<string, CodeReviewUpdate>;
};

const EMPTY: Timeline = { stages: [], ended: false, problem: null, segments: [], reviews: {} };

/** How far back a candidate segment may be anchored to the moment they started speaking. */
const SPEECH_ANCHOR_WINDOW_MS = 60_000;

/**
 * Collects everything the room UI shows over time, stamping each item with the local time it
 * happened, inside the LiveKit event callbacks.
 *
 * Transcript order: LiveKit refreshes a segment's timestamp on every update, and Gemini sends
 * the candidate's words only when it starts replying, so sorting by that timestamp pushed the
 * candidate's bubble below the reply. Here each segment keeps the time it first appeared, and a
 * candidate segment is anchored to when they started speaking.
 */
class TimelineStore {
  #room: Room;
  #snapshot: Timeline = EMPTY;
  #listeners = new Set<() => void>();
  #firstSeen = new Map<string, number>();
  #speechStarts: number[] = [];
  #rawSegments: { id: string; fromCandidate: boolean; text: string }[] = [];
  #teardown: (() => void) | null = null;

  constructor(room: Room) {
    this.#room = room;
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    if (!this.#teardown) this.#teardown = this.#start();
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) {
        this.#teardown?.();
        this.#teardown = null;
      }
    };
  };

  getSnapshot = () => this.#snapshot;
  getServerSnapshot = () => EMPTY;

  #start(): () => void {
    const room = this.#room;

    const onAttributes = (_changed: Record<string, string>, participant: Participant) => this.#readAgent(participant);
    const onConnected = (participant: Participant) => this.#readAgent(participant);
    room.on(RoomEvent.ParticipantAttributesChanged, onAttributes);
    room.on(RoomEvent.ParticipantConnected, onConnected);
    for (const p of room.remoteParticipants.values()) this.#readAgent(p);

    const onSpeaking = (speaking: boolean) => {
      if (speaking) {
        this.#speechStarts.push(Date.now());
        this.#rebuildSegments();
      }
    };
    room.localParticipant.on(ParticipantEvent.IsSpeakingChanged, onSpeaking);

    const sub = setupTextStream(room, "lk.transcription").subscribe({
      error: (error: unknown) => {
        if (!isStreamCutByDisconnect(error)) console.error("transcript stream failed", error);
      },
      next: (streams) => {
        const now = Date.now();
        // Occasionally two streams carry the same segment id (a segment re-sent after an
        // interruption); keep one entry per segment, with the latest text, where it first appeared.
        const byId = new Map<string, { id: string; fromCandidate: boolean; text: string }>();
        for (const s of streams) {
          if (!isRealSpeech(s.text)) continue;
          const id = s.streamInfo.attributes?.["lk.segment_id"] ?? s.streamInfo.id;
          if (!this.#firstSeen.has(id)) this.#firstSeen.set(id, now);
          byId.set(id, { id, fromCandidate: s.participantInfo.identity === room.localParticipant.identity, text: s.text });
        }
        this.#rawSegments = [...byId.values()];
        this.#rebuildSegments();
      },
    });

    // Code review status from the interviewer agent (Round 3).
    room.registerTextStreamHandler(TOPICS.codeReview, (reader, { identity }) => {
      if (room.remoteParticipants.get(identity)?.kind !== ParticipantKind.AGENT) return;
      reader
        .readAll()
        .then((text) => this.#onReview(text))
        .catch(() => {});
    });

    return () => {
      room.off(RoomEvent.ParticipantAttributesChanged, onAttributes);
      room.off(RoomEvent.ParticipantConnected, onConnected);
      room.localParticipant.off(ParticipantEvent.IsSpeakingChanged, onSpeaking);
      room.unregisterTextStreamHandler(TOPICS.codeReview);
      sub.unsubscribe();
    };
  }

  #onReview(text: string): void {
    let update: CodeReviewUpdate;
    try {
      update = JSON.parse(text) as CodeReviewUpdate;
    } catch {
      return;
    }
    if (typeof update?.id !== "string") return;
    this.#emit({ ...this.#snapshot, reviews: { ...this.#snapshot.reviews, [update.id]: update } });
  }

  #readAgent(participant: Participant): void {
    if (participant.kind !== ParticipantKind.AGENT) return;
    const attrs = participant.attributes;
    const stage = attrs[ATTRIBUTES.stage];
    if (!stage) return;
    const now = Date.now();
    const prev = this.#snapshot;
    let next = prev;

    if (stage === "ended") {
      if (!prev.ended) next = { ...next, ended: true };
    } else if ((STAGES as readonly string[]).includes(stage) && prev.stages.at(-1)?.stage !== stage) {
      const durationSec = Number(attrs[ATTRIBUTES.stageDurationSec] ?? 0);
      next = { ...next, stages: [...prev.stages, { stage: stage as InterviewStage, at: now, durationSec }] };
    }

    const rawProblem = attrs[ATTRIBUTES.problem];
    if (rawProblem && !prev.problem) {
      try {
        next = { ...next, problem: { problem: JSON.parse(rawProblem) as CodingProblem, at: now } };
      } catch {
        // ignore malformed attribute
      }
    }
    if (next !== prev) this.#emit(next);
  }

  #rebuildSegments(): void {
    const segments = this.#rawSegments.map((s) => {
      const seen = this.#firstSeen.get(s.id) ?? Date.now();
      let at = seen;
      if (s.fromCandidate) {
        const start = this.#speechStarts.findLast((t) => t <= seen && seen - t < SPEECH_ANCHOR_WINDOW_MS);
        if (start !== undefined) at = start;
      }
      return { ...s, at };
    });
    this.#emit({ ...this.#snapshot, segments });
  }

  #emit(next: Timeline): void {
    this.#snapshot = next;
    for (const l of this.#listeners) l();
  }
}

export function useInterviewTimeline(): Timeline {
  const room = useRoomContext();
  const store = useMemo(() => new TimelineStore(room), [room]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
}
