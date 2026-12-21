"use client";

import {
  ATTRIBUTES,
  type CodeReviewUpdate,
  type CodingProblem,
  type InterviewStage,
  STAGES,
  TOPICS,
  type TurnState,
} from "@jobnova/shared";
import { setupTextStream } from "@livekit/components-core";
import { useRoomContext } from "@livekit/components-react";
import { type Participant, ParticipantEvent, ParticipantKind, type RemoteParticipant, type Room, RoomEvent } from "livekit-client";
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
 * What Gemini sometimes puts in its transcript besides speech: tool calls written out as text
 * ("<tools><handOver answerSeconds=60/></tools>"), and placeholders like "<no speech>{pause}",
 * "(No speech detected)" or "<!-- Empty". Removed before showing a line.
 */
function cleanSpeech(text: string): string {
  return text
    .replace(/<tools>[\s\S]*?(<\/tools>|$)/gi, "")
    .replace(/<!--[\s\S]*?(-->|$)|<[^>]*>|\{[^}]*\}|\([^)]*no speech[^)]*\)|\[[^\]]*no speech[^\]]*\]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Skip segments with no real words: empty or punctuation-only ("..."), or nothing left after cleaning. */
function isRealSpeech(text: string): boolean {
  const stripped = cleanSpeech(text);
  if (/^\W*no speech( detected)?\W*$/i.test(stripped)) return false;
  return /[\p{L}\p{N}]/u.test(stripped);
}

export type StageMark = { stage: InterviewStage; at: number; durationSec: number };
/** One chat bubble. `cut`: the interviewer was interrupted before finishing the sentence. */
export type Segment = { id: string; fromCandidate: boolean; text: string; at: number; cut?: boolean };
/** Who has the floor, with the local time the UI saw it change (for the answer countdown). */
export type TurnMark = TurnState & { at: number };

export type Timeline = {
  stages: StageMark[];
  ended: boolean;
  problem: { problem: CodingProblem; at: number } | null;
  segments: Segment[];
  /** Latest review status per code submission id. */
  reviews: Record<string, CodeReviewUpdate>;
  turn: TurnMark | null;
  /** "ok", "off", or why the avatar isn't there. */
  avatarStatus: string | null;
  /** The interviewer agent's identity (for the Done RPC). */
  agentIdentity: string | null;
  /** The interviewer left before the interview ended (crash or network). */
  agentLeft: boolean;
};

const EMPTY: Timeline = {
  stages: [],
  ended: false,
  problem: null,
  segments: [],
  reviews: {},
  turn: null,
  avatarStatus: null,
  agentIdentity: null,
  agentLeft: false,
};

/** How far back a candidate segment may be anchored to the moment they started speaking. */
const SPEECH_ANCHOR_WINDOW_MS = 60_000;
/** Pieces from the same speaker closer together than this are one bubble (an interrupted line resumed). */
const MERGE_GAP_MS = 2500;
/** A line that hasn't changed for this long, with someone else speaking after it, is finished. */
const SETTLED_MS = 2000;

type RawSegment = { id: string; fromCandidate: boolean; text: string };

/**
 * Collects everything the room UI shows over time, stamping each item with the local time it
 * happened, inside the LiveKit event callbacks.
 *
 * Transcript order: LiveKit refreshes a segment's timestamp on every update, and Gemini sends
 * the candidate's words only when it starts replying, so sorting by that timestamp pushed the
 * candidate's bubble below the reply. Here each segment keeps the time it first appeared, and a
 * candidate segment is anchored to when they started speaking.
 *
 * Bubbles: pieces of one line split by an interruption are merged back into one bubble, the same
 * words twice in a row are shown once, and a line the interviewer didn't finish ends with "—".
 */
class TimelineStore {
  #room: Room;
  #snapshot: Timeline = EMPTY;
  #listeners = new Set<() => void>();
  #firstSeen = new Map<string, number>();
  #lastChanged = new Map<string, { text: string; at: number }>();
  #speechStarts: number[] = [];
  #rawSegments: RawSegment[] = [];
  #teardown: (() => void) | null = null;
  #settleTimer: ReturnType<typeof setTimeout> | null = null;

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
    const onDisconnected = (participant: RemoteParticipant) => {
      const s = this.#snapshot;
      if (participant.identity === s.agentIdentity && !s.ended) this.#emit({ ...s, agentLeft: true });
    };
    room.on(RoomEvent.ParticipantAttributesChanged, onAttributes);
    room.on(RoomEvent.ParticipantConnected, onConnected);
    room.on(RoomEvent.ParticipantDisconnected, onDisconnected);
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
        const byId = new Map<string, RawSegment>();
        for (const s of streams) {
          if (!isRealSpeech(s.text)) continue;
          const id = s.streamInfo.attributes?.["lk.segment_id"] ?? s.streamInfo.id;
          if (!this.#firstSeen.has(id)) this.#firstSeen.set(id, now);
          const text = cleanSpeech(s.text);
          if (this.#lastChanged.get(id)?.text !== text) this.#lastChanged.set(id, { text, at: now });
          byId.set(id, { id, fromCandidate: s.participantInfo.identity === room.localParticipant.identity, text });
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
      room.off(RoomEvent.ParticipantDisconnected, onDisconnected);
      room.localParticipant.off(ParticipantEvent.IsSpeakingChanged, onSpeaking);
      room.unregisterTextStreamHandler(TOPICS.codeReview);
      sub.unsubscribe();
      if (this.#settleTimer) clearTimeout(this.#settleTimer);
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
    if (!stage) return; // the avatar is an agent too, but only the interviewer publishes the stage
    const now = Date.now();
    const prev = this.#snapshot;
    let next = prev;

    if (prev.agentIdentity !== participant.identity) next = { ...next, agentIdentity: participant.identity };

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

    const rawTurn = attrs[ATTRIBUTES.turn];
    if (rawTurn) {
      try {
        const turn = JSON.parse(rawTurn) as TurnState;
        if (turn.seq !== prev.turn?.seq) next = { ...next, turn: { ...turn, at: now } };
      } catch {
        // ignore malformed attribute
      }
    }

    const avatar = attrs[ATTRIBUTES.avatar];
    if (avatar && avatar !== prev.avatarStatus) next = { ...next, avatarStatus: avatar };

    if (next !== prev) this.#emit(next);
  }

  #rebuildSegments(): void {
    const now = Date.now();
    const placed = this.#rawSegments
      .map((s) => {
        const seen = this.#firstSeen.get(s.id) ?? now;
        let at = seen;
        if (s.fromCandidate) {
          const start = this.#speechStarts.findLast((t) => t <= seen && seen - t < SPEECH_ANCHOR_WINDOW_MS);
          if (start !== undefined) at = start;
        }
        return { ...s, at, changedAt: this.#lastChanged.get(s.id)?.at ?? seen };
      })
      .sort((a, b) => a.at - b.at);

    const stageStarts = this.#snapshot.stages.map((m) => m.at);
    const segments: (Segment & { changedAt: number })[] = [];
    for (const s of placed) {
      const last = segments.at(-1);
      const acrossStage = last ? stageStarts.some((t) => t > last.at && t <= s.at) : false;
      if (last && last.fromCandidate === s.fromCandidate && !acrossStage) {
        const same = normalize(last.text) === normalize(s.text);
        if (same) continue; // the same words twice in a row
        if (s.at - last.changedAt < MERGE_GAP_MS) {
          last.text = `${last.text.trim()} ${s.text.trim()}`;
          last.changedAt = Math.max(last.changedAt, s.changedAt);
          continue;
        }
      }
      segments.push({ ...s });
    }

    // An interviewer line that stopped mid-sentence, with someone else speaking after it.
    let pending = false;
    const out: Segment[] = segments.map((s, i) => {
      const settled = now - s.changedAt >= SETTLED_MS;
      const followed = i < segments.length - 1;
      if (!s.fromCandidate && !settled) pending = true;
      const cut = !s.fromCandidate && settled && followed && !/[.!?…。！？।"”'’)]\s*$/.test(s.text.trim());
      return { id: s.id, fromCandidate: s.fromCandidate, text: s.text, at: s.at, cut };
    });
    this.#emit({ ...this.#snapshot, segments: out });

    // Look again once the newest line settles, to mark it if it was cut off.
    if (this.#settleTimer) clearTimeout(this.#settleTimer);
    this.#settleTimer = pending ? setTimeout(() => this.#rebuildSegments(), SETTLED_MS) : null;
  }

  #emit(next: Timeline): void {
    this.#snapshot = next;
    for (const l of this.#listeners) l();
  }
}

const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function useInterviewTimeline(): Timeline {
  const room = useRoomContext();
  const store = useMemo(() => new TimelineStore(room), [room]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
}
