"use client";

import {
  BarVisualizer,
  TrackToggle,
  useLocalParticipant,
  useRoomContext,
  useTranscriptions,
  useVoiceAssistant,
} from "@livekit/components-react";
import { Track } from "livekit-client";
import { useEffect, useMemo, useRef } from "react";

const STATE_LABEL: Record<string, string> = {
  disconnected: "Disconnected",
  connecting: "Connecting…",
  "pre-connect-buffering": "Connecting…",
  initializing: "Interviewer is joining…",
  idle: "Interviewer is joining…",
  listening: "Listening",
  thinking: "Thinking…",
  speaking: "Speaking",
  failed: "The interviewer couldn't join",
};

export function InterviewRoom() {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  const { state, audioTrack } = useVoiceAssistant();
  const transcriptions = useTranscriptions();
  const bottomRef = useRef<HTMLDivElement>(null);

  const lines = useMemo(
    () =>
      [...transcriptions]
        .sort((a, b) => a.streamInfo.timestamp - b.streamInfo.timestamp)
        .filter((t) => t.text.trim())
        .map((t) => ({
          id: t.streamInfo.id,
          fromCandidate: t.participantInfo.identity === localParticipant.identity,
          text: t.text,
        })),
    [transcriptions, localParticipant.identity],
  );

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [lines]);

  return (
    <div className="flex w-full max-w-3xl flex-1 flex-col gap-4">
      <section className="flex h-64 flex-col items-center justify-center gap-4 rounded-2xl border border-white/10 bg-white/5">
        <BarVisualizer state={state} trackRef={audioTrack} barCount={7} className="interviewer-bars h-24" />
        <p className="text-sm text-zinc-400" aria-live="polite">
          {STATE_LABEL[state] ?? state}
        </p>
      </section>

      <section className="flex min-h-48 flex-1 flex-col gap-3 overflow-y-auto rounded-2xl border border-white/10 bg-white/5 p-4">
        {lines.length === 0 ? (
          <p className="text-sm text-zinc-500">The transcript will appear here.</p>
        ) : (
          lines.map((line) => (
            <div key={line.id} className={line.fromCandidate ? "self-end text-right" : "self-start"}>
              <span className="block text-xs text-zinc-500">{line.fromCandidate ? "You" : "Interviewer"}</span>
              <p
                className={`mt-0.5 inline-block max-w-prose rounded-xl px-3 py-2 text-sm ${
                  line.fromCandidate ? "bg-sky-500/20 text-sky-50" : "bg-white/10 text-zinc-100"
                }`}
              >
                {line.text}
              </p>
            </div>
          ))
        )}
        <div ref={bottomRef} />
      </section>

      <div className="flex items-center justify-center gap-3">
        <TrackToggle
          source={Track.Source.Microphone}
          className="rounded-full border border-white/15 px-4 py-2 text-sm text-zinc-100 hover:bg-white/10"
        >
          Microphone
        </TrackToggle>
        <button
          type="button"
          onClick={() => room.disconnect()}
          className="rounded-full bg-rose-500 px-4 py-2 text-sm font-medium text-white hover:bg-rose-400"
        >
          End interview
        </button>
      </div>
    </div>
  );
}
