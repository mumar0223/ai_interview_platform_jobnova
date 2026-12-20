"use client";

import type { CandidateProfile } from "@jobnova/shared";
import { LiveKitRoom, RoomAudioRenderer } from "@livekit/components-react";
import { useState } from "react";
import { toast } from "sonner";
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
      onDisconnected={() => {
        setDetails(null);
        toast("Interview ended", { description: "Thanks for practicing. Start again whenever you're ready." });
      }}
      onMediaDeviceFailure={() =>
        toast.error("Microphone unavailable", {
          description: "Allow microphone access in your browser, then unmute.",
        })
      }
      onError={(e) => toast.error("Connection problem", { description: e.message })}
      className="flex flex-1 flex-col"
    >
      <InterviewRoom />
      <RoomAudioRenderer />
    </LiveKitRoom>
  );
}
