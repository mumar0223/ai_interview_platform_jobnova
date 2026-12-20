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
import { CameraOff, MonitorUp, MonitorX, PhoneOff } from "lucide-react";
import { useEffect } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { DeviceToggle } from "./device-toggle";
import { useInterviewTimeline } from "./interview-timeline";
import { StageTracker } from "./stage-tracker";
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

export function InterviewRoom({ onEnded }: { onEnded: () => void }) {
  const room = useRoomContext();
  const { state, audioTrack, videoTrack } = useVoiceAssistant();
  const timeline = useInterviewTimeline();
  const current = timeline.stages.at(-1);
  const live = state === "listening" || state === "thinking" || state === "speaking";
  const coding = current?.stage === "coding";

  useEffect(() => {
    if (timeline.ended) onEnded();
  }, [timeline.ended, onEnded]);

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
              <p className="text-sm text-muted-foreground">{live ? "Voice only" : "Your interviewer is joining…"}</p>
            </div>
          )}

          <Badge variant="secondary" className="absolute top-3 left-3 gap-1.5 bg-background/80 backdrop-blur" aria-live="polite">
            <span
              className={cn(
                "size-1.5 rounded-full",
                state === "speaking" ? "animate-pulse bg-foreground" : live ? "bg-foreground/60" : "bg-muted-foreground/40",
              )}
            />
            {STATE_LABEL[state] ?? state}
          </Badge>

          <SelfView />
        </section>

        <StageTracker stage={current?.stage ?? null} startedAt={current?.at ?? null} durationSec={current?.durationSec ?? 0} />

        <div className="flex flex-wrap items-center justify-center gap-2">
          <DeviceToggle device="microphone" />
          <DeviceToggle device="camera" />
          <ScreenShareButton enabled={coding} />
          <Button variant="destructive" size="lg" onClick={() => room.disconnect()}>
            <PhoneOff data-icon="inline-start" />
            End interview
          </Button>
        </div>
      </div>

      <Transcript timeline={timeline} codingActive={coding} />
    </div>
  );
}

/** The candidate's own camera, picture-in-picture like a video call. */
function SelfView() {
  const { localParticipant, cameraTrack, isScreenShareEnabled } = useLocalParticipant();
  const showVideo = cameraTrack && !cameraTrack.isMuted;

  return (
    <div className="absolute right-3 bottom-3 flex flex-col items-end gap-2">
      {isScreenShareEnabled && (
        <Badge variant="secondary" className="gap-1.5 bg-background/80 backdrop-blur">
          <MonitorUp /> Sharing your screen
        </Badge>
      )}
      <div className="aspect-video w-36 overflow-hidden rounded-lg border bg-background/80 shadow-lg backdrop-blur sm:w-48">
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
      {sharing ? "Stop sharing" : "Share screen"}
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
