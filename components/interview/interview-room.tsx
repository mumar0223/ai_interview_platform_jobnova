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
import { AudioLines, Check, CameraOff, Download, FileText, MonitorUp, MonitorX, PhoneOff, Unplug } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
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
import { useCandidateAudio } from "./use-candidate-audio";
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
  // The turn the candidate clicked Done for: the bar goes away at once, not when the
  // interviewer's confirmation arrives.
  const [doneFor, setDoneFor] = useState<number | null>(null);
  const answered = doneFor !== null && doneFor === timeline.turn?.seq;
  // The floor is the candidate's until they click Done or their time runs out ("thinking" can
  // show up meanwhile while Gemini follows along; it can't speak until the answer is over).
  const yourTurn = timeline.turn?.owner === "candidate" && state !== "speaking" && !answered;
  // The answer went to the interviewer and its reply hasn't started yet.
  const waitingForReply = live && state !== "speaking" && (timeline.turn?.owner === "interviewer" || answered);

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

  useAvatarToast(timeline.avatarStatus);

  const { microphoneTrack } = useLocalParticipant();
  const mic = microphoneTrack?.track?.mediaStreamTrack;
  const candidateAudio = useCandidateAudio({
    room,
    agentIdentity: timeline.agentIdentity,
    mic,
    muted: !microphoneTrack || microphoneTrack.isMuted,
    turn: timeline.turn,
  });
  useBargeIn({
    room,
    agentIdentity: timeline.agentIdentity,
    mic,
    interviewer: audioTrack?.publication?.track?.mediaStreamTrack,
    interviewerSpeaking: state === "speaking" && timeline.turn?.owner !== "candidate",
    onBargeIn: candidateAudio.bargeIn,
    onIgnored: candidateAudio.bargeInIgnored,
  });

  const turnRef = useRef(timeline.turn);
  const doneForRef = useRef<number | null>(null);
  useEffect(() => {
    turnRef.current = timeline.turn;
  }, [timeline.turn]);

  /** Ends the answer: its last piece of audio first, then "Done". */
  const sendDone = useCallback(async () => {
    const agent = timeline.agentIdentity;
    const turn = turnRef.current;
    if (!agent || turn?.owner !== "candidate" || doneForRef.current === turn.seq) return;
    const seq = turn.seq;
    doneForRef.current = seq;
    setDoneFor(seq);
    await candidateAudio.finishTurn();
    try {
      const result = await room.localParticipant.performRpc({ destinationIdentity: agent, method: RPC_DONE, payload: "" });
      if (result !== "not_your_turn") return;
    } catch (error) {
      console.warn("[done] the interviewer didn't confirm Done", error);
      // On a slow connection the reply can time out although the interviewer got it: then the
      // floor moves on within a moment.
      await new Promise((r) => setTimeout(r, 1000));
      const now = turnRef.current;
      if (now?.owner !== "candidate" || now.seq !== seq) return;
      toast.error("Couldn't reach the interviewer", { description: "Your answer is still being recorded. Click Done again." });
    }
    // The answer goes on: keep recording it and show the Done button again.
    candidateAudio.resumeTurn();
    doneForRef.current = null;
    setDoneFor((current) => (current === seq ? null : current));
  }, [room, timeline.agentIdentity, candidateAudio]);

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
                {yourTurn ? "Your turn" : waitingForReply ? "Thinking" : (STATE_LABEL[state] ?? state)}
              </Badge>
            </div>
          </div>
          <StageTracker stage={current?.stage ?? null} startedAt={current?.at ?? null} durationSec={current?.durationSec ?? 0} />
        </div>

        <ScreenPreview />
        <SelfView />

        {/* Bottom: your turn, and the call controls. */}
        <div className="absolute inset-x-0 bottom-3 flex flex-col items-center gap-2 px-3">
          <TurnBar timeline={timeline} yourTurn={yourTurn} onDone={sendDone} />
          {/* A clicked button gives up focus, so a later Space can't press it again (mic, End). */}
          <div
            className="flex flex-wrap items-center justify-center gap-2 rounded-2xl border bg-background/85 p-2 shadow-lg backdrop-blur"
            onClick={(e) => {
              if (e.detail > 0) (e.target as HTMLElement).closest("button")?.blur();
            }}
          >
            <DeviceToggle device="microphone" />
            <DeviceToggle device="camera" />
            <ScreenShareButton enabled={coding} />
            <ThemeToggle />
            {process.env.NODE_ENV === "development" && <DevRecordingButton onDownload={candidateAudio.downloadRecording} />}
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

/** Typing (the code box, a text field) or choosing in an open menu: Space belongs to that. */
function spaceBelongsTo(target: EventTarget | null): boolean {
  const el = target instanceof HTMLElement ? target : null;
  if (!el) return false;
  return el.isContentEditable || Boolean(el.closest("input, textarea, select, [role=menuitem], [role=menuitemradio], [role=option]"));
}

/**
 * "Your turn" with the time the interviewer gave for this answer, and the Done button. Space does
 * the same as Done anywhere except while typing or choosing in a menu, also when a button has
 * focus (instead of pressing that button).
 */
function TurnBar({ timeline, yourTurn, onDone }: { timeline: Timeline; yourTurn: boolean; onDone: () => Promise<void> }) {
  const turn = timeline.turn;
  const left = useCountdown(yourTurn && turn?.seconds ? turn.at : null, turn?.seconds ?? 0);

  const done = useCallback(() => {
    if (yourTurn) void onDone();
  }, [yourTurn, onDone]);

  useEffect(() => {
    if (!yourTurn) return;
    const isSpace = (e: KeyboardEvent) => e.code === "Space" && !e.ctrlKey && !e.metaKey && !e.altKey && !spaceBelongsTo(e.target);
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isSpace(e)) return;
      e.preventDefault();
      if (!e.repeat) done();
    };
    // A focused button is pressed on keyup: stop that too.
    const onKeyUp = (e: KeyboardEvent) => {
      if (isSpace(e)) e.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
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
      <Button size="sm" className="rounded-full" onClick={done}>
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

/** Says why there's no avatar (Tavus didn't start, or it left the call), once per reason. */
function useAvatarToast(status: string | null) {
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (!status || status === "ok" || shown.current === status) return;
    shown.current = status;
    if (status === "off") {
      toast("Voice only", { description: "The avatar is turned off for this interview.", duration: 6000 });
    } else {
      toast.warning("Avatar unavailable", {
        description: `${status}. The interview continues with voice only.`,
        duration: 6000,
      });
    }
  }, [status]);
}

/** Development only: download what the interviewer heard from your mic (the last 20 s). */
function DevRecordingButton({ onDownload }: { onDownload: () => boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="outline"
            size="icon-lg"
            aria-label="Download what the interviewer heard"
            onClick={() => {
              if (!onDownload()) toast("Nothing recorded yet", { description: "Your mic audio is sent during your turns only." });
            }}
          />
        }
      >
        <Download />
      </TooltipTrigger>
      <TooltipContent>Dev: download what the interviewer heard (last 20 s)</TooltipContent>
    </Tooltip>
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
