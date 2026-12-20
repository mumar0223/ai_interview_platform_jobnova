"use client";

import { useMediaDeviceSelect, useTrackToggle } from "@livekit/components-react";
import { Track } from "livekit-client";
import { ChevronDown, Mic, MicOff } from "lucide-react";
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

/** Mute toggle plus a dropdown to switch microphones, styled as one split button. */
export function MicControl() {
  const { enabled, toggle, pending } = useTrackToggle({ source: Track.Source.Microphone });
  const { devices, activeDeviceId, setActiveMediaDevice } = useMediaDeviceSelect({ kind: "audioinput" });

  return (
    <div className="flex items-center">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant={enabled ? "secondary" : "outline"}
              size="lg"
              className="rounded-r-none"
              disabled={pending}
              onClick={() => void toggle()}
              aria-label={enabled ? "Mute microphone" : "Unmute microphone"}
            />
          }
        >
          {enabled ? <Mic data-icon="inline-start" /> : <MicOff data-icon="inline-start" />}
          {enabled ? "Mute" : "Unmute"}
        </TooltipTrigger>
        <TooltipContent>{enabled ? "Mute your microphone" : "Unmute your microphone"}</TooltipContent>
      </Tooltip>

      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant={enabled ? "secondary" : "outline"}
              size="icon-lg"
              className="rounded-l-none border-l border-l-background/40"
              aria-label="Choose microphone"
            />
          }
        >
          <ChevronDown />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="center" className="w-64">
          <DropdownMenuLabel>Microphone</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={activeDeviceId}
            onValueChange={(id) => void setActiveMediaDevice(String(id))}
          >
            {devices.map((device) => (
              <DropdownMenuRadioItem key={device.deviceId} value={device.deviceId}>
                <span className="truncate">{device.label || "Microphone"}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
