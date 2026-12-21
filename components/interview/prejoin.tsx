"use client";

import { BarVisualizer, useMediaDevices } from "@livekit/components-react";
import { createLocalAudioTrack, createLocalVideoTrack, type LocalAudioTrack, type LocalVideoTrack } from "livekit-client";
import { ArrowLeft, Camera, CameraOff, ChevronDown, Mic, MicOff, Video } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { micCaptureOptions } from "./mic-settings";

export type JoinChoices = {
  audioEnabled: boolean;
  videoEnabled: boolean;
  audioDeviceId?: string;
  videoDeviceId?: string;
};

/** Camera and mic check before joining, like a video call's pre-join screen. */
export function PreJoin({
  name,
  role,
  onJoin,
  onBack,
}: {
  name: string;
  role: string;
  onJoin: (choices: JoinChoices) => void;
  onBack: () => void;
}) {
  const [audioEnabled, setAudioEnabled] = useState(true);
  const [videoEnabled, setVideoEnabled] = useState(true);
  const [audioDeviceId, setAudioDeviceId] = useState<string>();
  const [videoDeviceId, setVideoDeviceId] = useState<string>();
  const [error, setErrorState] = useState<string | null>(null);
  const setError = useCallback((message: string) => setErrorState(message), []);

  const videoTrack = usePreviewTrack("video", videoEnabled, videoDeviceId, setError);
  const audioTrack = usePreviewTrack("audio", audioEnabled, audioDeviceId, setError);

  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = videoRef.current;
    if (!el || !videoTrack) return;
    videoTrack.attach(el);
    return () => {
      videoTrack.detach(el);
    };
  }, [videoTrack]);

  const mics = useMediaDevices({ kind: "audioinput" });
  const cams = useMediaDevices({ kind: "videoinput" });

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-4">
      <Button variant="ghost" size="sm" className="w-fit" onClick={onBack}>
        <ArrowLeft data-icon="inline-start" /> Back
      </Button>
      <Card>
        <CardHeader>
          <CardTitle>Check your camera and microphone</CardTitle>
          <CardDescription>
            Your interviewer sees your camera during the whole interview, like a video call.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="relative aspect-video w-full overflow-hidden rounded-xl border bg-muted">
            {videoEnabled && videoTrack ? (
              <video ref={videoRef} className="size-full -scale-x-100 object-cover" autoPlay muted playsInline />
            ) : (
              <div className="flex size-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                <CameraOff className="size-5" /> {videoEnabled ? "Starting camera…" : "Camera is off"}
              </div>
            )}
            <Badge variant="secondary" className="absolute top-3 left-3 bg-background/80 backdrop-blur">
              {name} · {role}
            </Badge>
            {audioEnabled && audioTrack && (
              <div className="absolute right-3 bottom-3 flex h-8 items-center rounded-md bg-background/80 px-2 backdrop-blur">
                <BarVisualizer track={audioTrack} barCount={5} className="interviewer-bars mic-bars h-5" />
              </div>
            )}
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <DeviceChooser
              icon={audioEnabled ? Mic : MicOff}
              label="Microphone"
              enabled={audioEnabled}
              onToggle={() => setAudioEnabled((v) => !v)}
              devices={mics}
              value={audioDeviceId}
              onChange={setAudioDeviceId}
            />
            <DeviceChooser
              icon={videoEnabled ? Camera : CameraOff}
              label="Camera"
              enabled={videoEnabled}
              onToggle={() => setVideoEnabled((v) => !v)}
              devices={cams}
              value={videoDeviceId}
              onChange={setVideoDeviceId}
            />
          </div>
          {error && (
            <p className="text-sm text-destructive">{error}. Check your browser&apos;s camera and microphone permissions.</p>
          )}
        </CardContent>
        <CardFooter className="justify-end">
          <Button size="lg" onClick={() => onJoin({ audioEnabled, videoEnabled, audioDeviceId, videoDeviceId })}>
            <Video data-icon="inline-start" /> Join interview
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
}

/**
 * One local preview track. Each effect run owns the track it creates and stops it on cleanup,
 * so React's dev-mode double effects can't leave a stopped track on screen (which happened
 * with usePreviewTracks).
 */
function usePreviewTrack<K extends "audio" | "video">(
  kind: K,
  enabled: boolean,
  deviceId: string | undefined,
  onError: (message: string) => void,
): (K extends "video" ? LocalVideoTrack : LocalAudioTrack) | undefined {
  type T = K extends "video" ? LocalVideoTrack : LocalAudioTrack;
  const [track, setTrack] = useState<T>();
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let created: T | undefined;
    const create =
      kind === "video" ? createLocalVideoTrack({ deviceId }) : createLocalAudioTrack({ ...micCaptureOptions(), deviceId });
    create
      .then((t) => {
        created = t as T;
        if (cancelled) t.stop();
        else setTrack(created);
      })
      .catch((e: unknown) => {
        if (!cancelled) onError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
      created?.stop();
      setTrack(undefined);
    };
  }, [kind, enabled, deviceId, onError]);
  return enabled ? track : undefined;
}

function DeviceChooser({
  icon: Icon,
  label,
  enabled,
  onToggle,
  devices,
  value,
  onChange,
}: {
  icon: typeof Mic;
  label: string;
  enabled: boolean;
  onToggle: () => void;
  devices: MediaDeviceInfo[];
  value?: string;
  onChange: (id: string) => void;
}) {
  const current = devices.find((d) => d.deviceId === value) ?? devices[0];
  return (
    <div className="flex items-center">
      <Button
        variant={enabled ? "secondary" : "outline"}
        size="icon-lg"
        className="rounded-r-none"
        onClick={onToggle}
        aria-label={enabled ? `Turn off ${label.toLowerCase()}` : `Turn on ${label.toLowerCase()}`}
      >
        <Icon />
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<Button variant="outline" size="lg" className="min-w-0 flex-1 justify-between rounded-l-none border-l-0 font-normal" />}
        >
          <span className="truncate">{current?.label || label}</span>
          <ChevronDown className="text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-(--anchor-width)">
          <DropdownMenuRadioGroup value={current?.deviceId ?? ""} onValueChange={(id) => onChange(String(id))}>
            {devices.map((d) => (
              <DropdownMenuRadioItem key={d.deviceId} value={d.deviceId}>
                <span className="truncate">{d.label || label}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
