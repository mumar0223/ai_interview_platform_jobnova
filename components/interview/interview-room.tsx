"use client";

import { BarVisualizer, useRoomContext, useVoiceAssistant, VideoTrack } from "@livekit/components-react";
import { PhoneOff } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { MicControl } from "./mic-control";
import { Transcript } from "./transcript";

const STATE_LABEL: Record<string, string> = {
  disconnected: "Disconnected",
  connecting: "Connecting",
  "pre-connect-buffering": "Connecting",
  initializing: "Joining",
  idle: "Joining",
  listening: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
  failed: "Couldn't join",
};

export function InterviewRoom() {
  const room = useRoomContext();
  const { state, audioTrack, videoTrack } = useVoiceAssistant();
  const live = state === "listening" || state === "thinking" || state === "speaking";

  return (
    <div className="grid flex-1 gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
      <div className="flex min-w-0 flex-col gap-4">
        <section className="relative aspect-video w-full overflow-hidden rounded-xl border bg-muted">
          {videoTrack ? (
            <VideoTrack trackRef={videoTrack} className="size-full object-cover" />
          ) : (
            <div className="flex size-full flex-col items-center justify-center gap-4">
              {live ? (
                <BarVisualizer state={state} trackRef={audioTrack} barCount={7} className="interviewer-bars h-24" />
              ) : (
                <Spinner className="size-6 text-muted-foreground" />
              )}
              <p className="text-sm text-muted-foreground">
                {live ? "Voice only" : "Your interviewer is joining…"}
              </p>
            </div>
          )}

          <div className="absolute top-3 left-3 flex items-center gap-2">
            <Badge variant="secondary" className="gap-1.5 bg-background/80 backdrop-blur" aria-live="polite">
              <span
                className={`size-1.5 rounded-full ${
                  state === "speaking"
                    ? "animate-pulse bg-foreground"
                    : live
                      ? "bg-foreground/60"
                      : "bg-muted-foreground/40"
                }`}
              />
              {STATE_LABEL[state] ?? state}
            </Badge>
          </div>
        </section>

        <div className="flex items-center justify-center gap-2">
          <MicControl />
          <Button variant="destructive" size="lg" onClick={() => room.disconnect()}>
            <PhoneOff data-icon="inline-start" />
            End interview
          </Button>
        </div>
      </div>

      <Transcript />
    </div>
  );
}
