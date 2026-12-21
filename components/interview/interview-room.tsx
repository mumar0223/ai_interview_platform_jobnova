"use client";

import { RPC_DONE } from "@jobnova/shared";
import {
  BarVisualizer,
  type TrackReference,
  useLocalParticipant,
  useMultibandTrackVolume,
  useRoomContext,
  useTrackToggle,
  useTracks,
  useVoiceAssistant,
  VideoTrack,
} from "@livekit/components-react";
import { Track } from "livekit-client";
import { AudioLines, Check, CameraOff, FileText, MonitorUp, MonitorX, PhoneOff, Unplug, VideoOff } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ThemeToggle } from "@/components/theme-toggle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { Submission } from "./code-submission";
import { DeviceToggle } from "./device-toggle";
import type { InterviewRecorder } from "./interview-recorder";
import { type Timeline, useInterviewTimeline } from "./interview-timeline";
import { StageProgress, StageTracker } from "./stage-tracker";
import { Transcript } from "./transcript";
import { useBargeIn } from "./use-barge-in";
import { useCountdown } from "./use-interview-state";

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
  const yourTurn = timeline.turn?.owner === "candidate" && state === "listening";

  // The interviewer said goodbye: hang up (after its last words reach the speakers) and go to the report.
  useEffect(() => {
    if (!timeline.ended) return;
    onEnded();
    const t = setTimeout(() => void room.disconnect(), 800);
    return () => clearTimeout(t);
  }, [timeline.ended, onEnded, room]);

  useEffect(() => {
    recorder.update(timeline, submissions);
  }, [recorder, timeline, submissions]);

  const { microphoneTrack } = useLocalParticipant();
  useBargeIn({
    room,
    agentIdentity: timeline.agentIdentity,
    mic: microphoneTrack?.track?.mediaStreamTrack,
    interviewer: audioTrack?.publication?.track?.mediaStreamTrack,
    interviewerSpeaking: state === "speaking" && timeline.turn?.owner !== "candidate",
  });

  const sendDone = useCallback(async () => {
    if (!timeline.agentIdentity) return;
    try {
      await room.localParticipant.performRpc({ destinationIdentity: timeline.agentIdentity, method: RPC_DONE, payload: "" });
    } catch {
      // The interviewer will still notice the end of the answer on its own.
    }
  }, [room, timeline.agentIdentity]);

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

        {/* Top: app name and who's talking, stage and timer. */}
        <div className="absolute inset-x-3 top-3 flex items-start justify-between gap-2">
          <div className="flex flex-col items-start gap-2">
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
                {yourTurn ? "Your turn" : (STATE_LABEL[state] ?? state)}
              </Badge>
            </div>
            <AvatarNote status={timeline.avatarStatus} hasVideo={Boolean(videoTrack)} />
          </div>
          <StageTracker stage={current?.stage ?? null} startedAt={current?.at ?? null} durationSec={current?.durationSec ?? 0} />
        </div>

        <ScreenPreview />
        <SelfView />

        {/* Bottom: your turn, and the call controls. */}
        <div className="absolute inset-x-0 bottom-3 flex flex-col items-center gap-2 px-3">
          <TurnBar timeline={timeline} yourTurn={yourTurn} onDone={sendDone} />
          <div className="flex flex-wrap items-center justify-center gap-2 rounded-2xl border bg-background/85 p-2 shadow-lg backdrop-blur">
            <DeviceToggle device="microphone" />
            <DeviceToggle device="camera" />
            <ScreenShareButton enabled={coding} />
            <ThemeToggle />
            <Button variant="destructive" size="lg" onClick={() => void room.disconnect()}>
              <PhoneOff data-icon="inline-start" />
              <span className="hidden sm:inline">End interview</span>
              <span className="sm:hidden">End</span>
            </Button>
          </div>
        </div>

        {timeline.agentLeft && !timeline.ended && <InterviewerLeft onReport={() => void room.disconnect()} />}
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

/**
 * "Your turn" with the time the interviewer gave for this answer, and the Done button. Space
 * does the same as Done, except while typing (the code box) or on another focused control.
 */
function TurnBar({ timeline, yourTurn, onDone }: { timeline: Timeline; yourTurn: boolean; onDone: () => Promise<void> }) {
  const turn = timeline.turn;
  const left = useCountdown(yourTurn && turn?.seconds ? turn.at : null, turn?.seconds ?? 0);
  const [sentFor, setSentFor] = useState<number | null>(null);
  const sent = sentFor !== null && sentFor === turn?.seq;

  const done = useCallback(() => {
    if (!yourTurn || sent || !turn) return;
    setSentFor(turn.seq);
    void onDone();
  }, [yourTurn, sent, turn, onDone]);

  useEffect(() => {
    if (!yourTurn) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest("input, textarea, select, button, a, [contenteditable=true], [role=menuitem], [role=menuitemradio]")) return;
      e.preventDefault();
      done();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [yourTurn, done]);

  if (!yourTurn) return null;
  return (
    <div className="flex items-center gap-2 rounded-full border bg-background/85 py-1 pr-1 pl-3 text-sm shadow-lg backdrop-blur" aria-live="polite">
      <span className="font-medium">Your turn</span>
      {left !== null && (
        <span
          className={cn("rounded-full bg-muted px-2 py-0.5 font-mono text-xs tabular-nums", left <= 10 && "bg-foreground text-background")}
          aria-label="Time left for this answer"
        >
          {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
        </span>
      )}
      <Button size="sm" className="rounded-full" onClick={done} disabled={sent}>
        <Check data-icon="inline-start" /> Done
        <kbd className="ml-1 hidden rounded border border-primary-foreground/30 px-1 font-sans text-[10px] sm:inline">Space</kbd>
      </Button>
    </div>
  );
}

/** Shown when the interviewer drops out of the call (crash or network) before the end. */
function InterviewerLeft({ onReport }: { onReport: () => void }) {
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/70 p-4 backdrop-blur-sm">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Unplug className="size-4" /> Interviewer disconnected
          </CardTitle>
          <CardDescription>
            The interviewer lost its connection. Everything so far is saved, so you can still get your report.
          </CardDescription>
        </CardHeader>
        <CardFooter>
          <Button onClick={onReport}>
            <FileText data-icon="inline-start" /> Get report
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
}

/** Why there's no avatar video, when Tavus didn't start. */
function AvatarNote({ status, hasVideo }: { status: string | null; hasVideo: boolean }) {
  if (hasVideo || !status || status === "ok" || status === "off") return null;
  return (
    <Badge variant="outline" className="max-w-72 gap-1.5 bg-background/80 backdrop-blur">
      <VideoOff /> <span className="truncate">Avatar unavailable: {status}</span>
    </Badge>
  );
}

/** Your shared screen, picture-in-picture at the bottom left, so you know what the interviewer sees. */
function ScreenPreview() {
  const { localParticipant } = useLocalParticipant();
  const screens = useTracks([Track.Source.ScreenShare], { onlySubscribed: false }).filter(
    (t): t is TrackReference => t.participant.identity === localParticipant.identity && Boolean(t.publication?.track),
  );
  const screen = screens[0];
  if (!screen) return null;
  return (
    <div className="absolute bottom-20 left-3 flex flex-col items-start gap-2 sm:bottom-3">
      <Badge variant="secondary" className="gap-1.5 bg-background/80 backdrop-blur">
        <MonitorUp /> Your screen · the interviewer sees this
      </Badge>
      <div className="aspect-video w-28 overflow-hidden rounded-lg border bg-background/80 shadow-lg sm:w-44">
        <VideoTrack trackRef={screen} className="size-full object-contain" />
      </div>
    </div>
  );
}

/** The candidate's own camera, picture-in-picture like a video call, with their mic level. */
function SelfView() {
  const { localParticipant, cameraTrack, microphoneTrack, isScreenShareEnabled } = useLocalParticipant();
  const showVideo = cameraTrack && !cameraTrack.isMuted;

  return (
    <div className="absolute right-3 bottom-20 flex flex-col items-end gap-2 sm:bottom-3">
      {isScreenShareEnabled && (
        <Badge variant="secondary" className="gap-1.5 bg-background/80 backdrop-blur sm:hidden">
          <MonitorUp /> Sharing your screen
        </Badge>
      )}
      <div className="relative aspect-video w-28 overflow-hidden rounded-lg border bg-background/80 shadow-lg backdrop-blur sm:w-44">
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
        {microphoneTrack && !microphoneTrack.isMuted && (
          <MicMeter trackRef={{ participant: localParticipant, publication: microphoneTrack, source: Track.Source.Microphone }} />
        )}
      </div>
    </div>
  );
}

/** Small level bars in the corner of the self view: what the microphone is picking up. */
function MicMeter({ trackRef }: { trackRef: TrackReference }) {
  const bands = useMultibandTrackVolume(trackRef, { bands: 5, loPass: 100, hiPass: 600 });
  return (
    <div
      className="absolute right-1.5 bottom-1.5 flex h-6 items-end gap-0.5 rounded-md bg-background/80 px-1.5 py-1 backdrop-blur"
      aria-label="Microphone level"
    >
      {bands.map((v, i) => (
        <span key={i} className="w-1 rounded-full bg-foreground" style={{ height: `${Math.max(12, Math.min(100, v * 160))}%` }} />
      ))}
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
