"use client";

import { LiveKitRoom, RoomAudioRenderer } from "@livekit/components-react";
import type { CandidateProfile } from "@jobnova/shared";
import { useState } from "react";
import type { ConnectionDetails } from "@/app/api/token/route";
import { InterviewRoom } from "./interview-room";
import { SetupForm } from "./setup-form";

type TokenError = { error?: string; fieldErrors?: Record<string, string> };

export function InterviewApp() {
  const [details, setDetails] = useState<ConnectionDetails | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  async function start(profile: CandidateProfile) {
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
      setDetails(body);
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!details) {
    return <SetupForm busy={busy} error={error} fieldErrors={fieldErrors} onSubmit={start} />;
  }

  return (
    <LiveKitRoom
      serverUrl={details.serverUrl}
      token={details.participantToken}
      connect
      audio
      video={false}
      onDisconnected={() => setDetails(null)}
      onMediaDeviceFailure={() => setError("Microphone access is needed for the interview. Allow it in your browser and try again.")}
      onError={(e) => setError(e.message)}
      className="flex w-full flex-1 flex-col items-center"
    >
      {error && (
        <p className="mb-4 w-full max-w-3xl rounded-lg bg-rose-500/10 px-3 py-2 text-sm text-rose-300">{error}</p>
      )}
      <InterviewRoom />
      <RoomAudioRenderer />
    </LiveKitRoom>
  );
}
