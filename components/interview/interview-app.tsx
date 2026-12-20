"use client";

import type { CandidateProfile } from "@jobnova/shared";
import { LiveKitRoom, RoomAudioRenderer } from "@livekit/components-react";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import type { ConnectionDetails } from "@/app/api/token/route";
import { InterviewComplete } from "./interview-complete";
import { InterviewRoom } from "./interview-room";
import { type JoinChoices, PreJoin } from "./prejoin";
import { SetupForm } from "./setup-form";

type TokenError = { error?: string; fieldErrors?: Record<string, string> };

type Step =
  | { name: "setup" }
  | { name: "prejoin"; details: ConnectionDetails }
  | { name: "room"; details: ConnectionDetails; choices: JoinChoices }
  | { name: "done"; details: ConnectionDetails; finished: boolean };

export function InterviewApp() {
  const [step, setStep] = useState<Step>({ name: "setup" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const finishedRef = useRef(false);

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
      setStep({ name: "prejoin", details: body });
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
          setStep({ name: "room", details: step.details, choices });
        }}
      />
    );
  }
  if (step.name === "done") {
    return (
      <InterviewComplete
        name={step.details.participantName}
        finished={step.finished}
        onRestart={() => setStep({ name: "setup" })}
      />
    );
  }

  const { details, choices } = step;
  return (
    <LiveKitRoom
      serverUrl={details.serverUrl}
      token={details.participantToken}
      connect
      audio={choices.audioEnabled ? { deviceId: choices.audioDeviceId } : false}
      video={choices.videoEnabled ? { deviceId: choices.videoDeviceId } : false}
      onDisconnected={() => setStep({ name: "done", details, finished: finishedRef.current })}
      onMediaDeviceFailure={() =>
        toast.error("Camera or microphone unavailable", {
          description: "Allow access in your browser, then turn it back on.",
        })
      }
      onError={(e) => toast.error("Connection problem", { description: e.message })}
      className="flex flex-1 flex-col"
    >
      <InterviewRoom onEnded={onEnded} />
      <RoomAudioRenderer />
    </LiveKitRoom>
  );
}
