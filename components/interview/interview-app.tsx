"use client";

import type { CandidateProfile } from "@jobnova/shared";
import { LiveKitRoom, RoomAudioRenderer } from "@livekit/components-react";
import type { RoomOptions } from "livekit-client";
import { useRouter } from "next/navigation";
import { useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { ConnectionDetails } from "@/app/api/token/route";
import { Spinner } from "@/components/ui/spinner";
import { InterviewRecorder } from "./interview-recorder";
import { InterviewRoom } from "./interview-room";
import { micCaptureOptions } from "./mic-settings";
import { type JoinChoices, PreJoin } from "./prejoin";
import { SetupForm } from "./setup-form";

type TokenError = { error?: string; fieldErrors?: Record<string, string> };

type Step =
  | { name: "setup" }
  | { name: "prejoin"; details: ConnectionDetails; profile: CandidateProfile }
  | { name: "room"; details: ConnectionDetails; choices: JoinChoices; recorder: InterviewRecorder }
  | { name: "leaving" };

export function InterviewApp() {
  const router = useRouter();
  const [step, setStep] = useState<Step>({ name: "setup" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const finishedRef = useRef(false);
  // The reference app's mic settings, also for a mic re-created after switching devices.
  const mic = useMemo(() => micCaptureOptions(), []);
  const roomOptions = useMemo<RoomOptions>(() => ({ audioCaptureDefaults: mic }), [mic]);

  async function submit(profile: CandidateProfile) {
    setBusy(true);
    setError(null);
    setFieldErrors({});
    try {
      const res = await fetch("/api/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(profile),
      });
      const body = (await res.json()) as ConnectionDetails & TokenError;
      if (!res.ok) {
        setError(body.error ?? "Couldn't start the interview.");
        setFieldErrors(body.fieldErrors ?? {});
        return;
      }
      setStep({ name: "prejoin", details: body, profile });
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  const onEnded = useCallback(() => {
    finishedRef.current = true;
  }, []);

  if (step.name === "setup") {
    return <SetupForm busy={busy} error={error} fieldErrors={fieldErrors} onSubmit={submit} />;
  }
  if (step.name === "prejoin") {
    return (
      <PreJoin
        name={step.details.participantName}
        role={step.details.normalizedRole}
        onBack={() => setStep({ name: "setup" })}
        onJoin={(choices) => {
          finishedRef.current = false;
          const { profile, details } = step;
          // Saved in this browser for the report. The resume is deliberately left out.
          const recorder = new InterviewRecorder(crypto.randomUUID(), {
            name: profile.name,
            targetRole: profile.targetRole,
            normalizedRole: details.normalizedRole,
            seniority: profile.seniority,
            pace: profile.pace,
            style: profile.style,
            language: profile.language,
          });
          void recorder.start();
          setStep({ name: "room", details, choices, recorder });
        }}
      />
    );
  }
  if (step.name === "leaving") {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner /> Preparing your report…
      </div>
    );
  }

  const { details, choices, recorder } = step;
  return (
    <LiveKitRoom
      serverUrl={details.serverUrl}
      token={details.participantToken}
      connect
      options={roomOptions}
      audio={choices.audioEnabled ? { ...mic, deviceId: choices.audioDeviceId } : false}
      video={choices.videoEnabled ? { deviceId: choices.videoDeviceId } : false}
      onDisconnected={() => {
        setStep({ name: "leaving" });
        void recorder.finish(finishedRef.current ? "finished" : "left").then(() => router.push(`/reports/${recorder.id}`));
      }}
      onMediaDeviceFailure={() =>
        toast.error("Camera or microphone unavailable", {
          description: "Allow access in your browser, then turn it back on.",
        })
      }
      onError={(e) => toast.error("Connection problem", { description: e.message })}
      // The call takes the whole window, over the site header, like a video-call app.
      className="fixed inset-0 z-50 flex flex-col bg-background"
    >
      <InterviewRoom onEnded={onEnded} recorder={recorder} />
      <RoomAudioRenderer />
    </LiveKitRoom>
  );
}
