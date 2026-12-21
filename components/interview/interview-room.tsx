"use client";

import {
  BarVisualizer,
  useLocalParticipant,
  useRoomContext,
  useTrackToggle,
  useVoiceAssistant,
  VideoTrack,
} from "@livekit/components-react";
import { Track } from "livekit-client";
import { AudioLines, CameraOff, MonitorUp, MonitorX, PhoneOff } from "lucide-react";
import { useEffect, useState } from "react";
import { ThemeToggle } from "@/components/theme-toggle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { Submission } from "./code-submission";
import { DeviceToggle } from "./device-toggle";
import type { InterviewRecorder } from "./interview-recorder";
import { useInterviewTimeline } from "./interview-timeline";
import { StageProgress, StageTracker } from "./stage-tracker";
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

/**
 * The call, filling the window like a video-call app: the interviewer's video with the app name,
 * stage and timer on top and the controls along the bottom, and the transcript beside it. The
 * page itself never scrolls; only the transcript does.
 */
export function InterviewRoom({ onEnded, recorder }: { onEnded: () => void; recorder: InterviewRecorder }) {
  const room = useRoomContext();
  const { state, audioTrack, videoTrack } = useVoiceAssistant();
  const timeline = useInterviewTimeline();
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const current = timeline.stages.at(-1);
  const live = state === "listening" || state === "thinking" || state === "speaking";
  const coding = current?.stage === "coding";

  useEffect(() => {
    if (timeline.ended) onEnded();
  }, [timeline.ended, onEnded]);

  useEffect(() => {
    recorder.update(timeline, submissions);
  }, [recorder, timeline, submissions]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-3 lg:flex-row">
      <section className="relative min-h-0 flex-1 overflow-hidden rounded-2xl border bg-muted">
        {videoTrack ? (
          <VideoTrack trackRef={videoTrack} className="absolute inset-0 size-full object-cover" />
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4">
            {live ? (
              <BarVisualizer state={state} trackRef={audioTrack} barCount={7} className="interviewer-bars h-24" />
            ) : (
              <Spinner className="size-6 text-muted-foreground" />
            )}
            <p className="text-sm text-muted-foreground">{live ? "Voice only" : "Your interviewer is joining…"}</p>
          </div>
        )}

        <StageProgress startedAt={current?.at ?? null} durationSec={current?.durationSec ?? 0} />

        {/* Top: app name and interviewer state, stage and timer. */}
        <div className="absolute inset-x-3 top-3 flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex items-center gap-2 rounded-full border bg-background/80 py-1 pr-3 pl-1 shadow-sm backdrop-blur">
              <span className="flex size-6 items-center justify-center rounded-full bg-primary text-primary-foreground">
                <AudioLines className="size-3.5" />
              </span>
              <span className="text-sm font-semibold tracking-tight">Jobnova</span>
            </span>
            <Badge variant="secondary" className="hidden gap-1.5 bg-background/80 backdrop-blur sm:inline-flex" aria-live="polite">
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  state === "speaking" ? "animate-pulse bg-foreground" : live ? "bg-foreground/60" : "bg-muted-foreground/40",
                )}
              />
              {STATE_LABEL[state] ?? state}
            </Badge>
          </div>
          <StageTracker stage={current?.stage ?? null} startedAt={current?.at ?? null} durationSec={current?.durationSec ?? 0} />
        </div>

        <SelfView />

        {/* Bottom: call controls. */}
        <div className="absolute inset-x-0 bottom-3 flex justify-center px-3">
          <div className="flex flex-wrap items-center justify-center gap-2 rounded-2xl border bg-background/85 p-2 shadow-lg backdrop-blur">
            <DeviceToggle device="microphone" />
            <DeviceToggle device="camera" />
            <ScreenShareButton enabled={coding} />
            <ThemeToggle />
            <Button variant="destructive" size="lg" onClick={() => room.disconnect()}>
              <PhoneOff data-icon="inline-start" />
              <span className="hidden sm:inline">End interview</span>
              <span className="sm:hidden">End</span>
            </Button>
          </div>
        </div>
      </section>

      <Transcript
        timeline={timeline}
        codingActive={coding}
        submissions={submissions}
        onSubmitted={(s) => setSubmissions((prev) => [...prev, s])}
      />
    </div>
  );
}

/** The candidate's own camera, picture-in-picture like a video call. */
function SelfView() {
  const { localParticipant, cameraTrack, isScreenShareEnabled } = useLocalParticipant();
  const showVideo = cameraTrack && !cameraTrack.isMuted;

  return (
    <div className="absolute right-3 bottom-20 flex flex-col items-end gap-2 sm:bottom-3">
      {isScreenShareEnabled && (
        <Badge variant="secondary" className="gap-1.5 bg-background/80 backdrop-blur">
          <MonitorUp /> Sharing your screen
        </Badge>
      )}
      <div className="aspect-video w-28 overflow-hidden rounded-lg border bg-background/80 shadow-lg backdrop-blur sm:w-44">
        {showVideo ? (
          <VideoTrack
            trackRef={{ participant: localParticipant, publication: cameraTrack, source: Track.Source.Camera }}
            className="size-full -scale-x-100 object-cover"
          />
        ) : (
          <div className="flex size-full items-center justify-center text-muted-foreground">
            <CameraOff className="size-4" />
          </div>
        )}
      </div>
    </div>
  );
}

function ScreenShareButton({ enabled }: { enabled: boolean }) {
  const { enabled: sharing, toggle, pending } = useTrackToggle({ source: Track.Source.ScreenShare });
  const button = (
    <Button
      variant={sharing ? "default" : "outline"}
      size="lg"
      disabled={!enabled || pending}
      onClick={() => void toggle()}
    >
      {sharing ? <MonitorX data-icon="inline-start" /> : <MonitorUp data-icon="inline-start" />}
      <span className="hidden sm:inline">{sharing ? "Stop sharing" : "Share screen"}</span>
    </Button>
  );
  if (enabled) return button;
  return (
    <Tooltip>
      <TooltipTrigger render={<span tabIndex={0} />}>{button}</TooltipTrigger>
      <TooltipContent>Available in Round 3, live coding</TooltipContent>
    </Tooltip>
  );
}
