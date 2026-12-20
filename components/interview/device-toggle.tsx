"use client";

import { useMediaDeviceSelect, useTrackToggle } from "@livekit/components-react";
import { Track } from "livekit-client";
import { Camera, CameraOff, ChevronDown, Mic, MicOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const CONFIG = {
  microphone: {
    source: Track.Source.Microphone,
    kind: "audioinput",
    label: "Microphone",
    On: Mic,
    Off: MicOff,
  },
  camera: {
    source: Track.Source.Camera,
    kind: "videoinput",
    label: "Camera",
    On: Camera,
    Off: CameraOff,
  },
} as const;

/** Split button: toggle the mic or camera, plus a dropdown to switch devices. */
export function DeviceToggle({ device }: { device: keyof typeof CONFIG }) {
  const { source, kind, label, On, Off } = CONFIG[device];
  const { enabled, toggle, pending } = useTrackToggle({ source });
  const { devices, activeDeviceId, setActiveMediaDevice } = useMediaDeviceSelect({ kind });
  const variant = enabled ? "secondary" : "outline";

  return (
    <div className="flex items-center">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant={variant}
              size="icon-lg"
              className="rounded-r-none"
              disabled={pending}
              onClick={() => void toggle()}
              aria-label={enabled ? `Turn off ${label.toLowerCase()}` : `Turn on ${label.toLowerCase()}`}
            />
          }
        >
          {enabled ? <On /> : <Off />}
        </TooltipTrigger>
        <TooltipContent>{enabled ? `Turn off ${label.toLowerCase()}` : `Turn on ${label.toLowerCase()}`}</TooltipContent>
      </Tooltip>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button variant={variant} size="icon-lg" className="w-7 rounded-l-none border-l border-l-background/40" aria-label={`Choose ${label.toLowerCase()}`} />
          }
        >
          <ChevronDown className="size-3.5" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="center" className="w-64">
          <DropdownMenuLabel>{label}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={activeDeviceId} onValueChange={(id) => void setActiveMediaDevice(String(id))}>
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
