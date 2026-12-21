"use client";

import { type InterviewStage, STAGE_INFO, STAGES } from "@jobnova/shared";
import { Clock } from "lucide-react";
import { cn } from "@/lib/utils";
import { useCountdown } from "./use-interview-state";

function formatTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Compact stage pill for the call window: current round, steps done, and time left. */
export function StageTracker({
  stage,
  startedAt,
  durationSec,
}: {
  stage: InterviewStage | null;
  startedAt: number | null;
  durationSec: number;
}) {
  const left = useCountdown(startedAt, durationSec);
  const current = stage ? STAGES.indexOf(stage) : -1;

  return (
    <div className="flex items-center gap-3 rounded-full border bg-background/80 py-1 pr-1 pl-3 text-sm shadow-sm backdrop-blur">
      <span className="hidden truncate font-medium sm:inline">{stage ? STAGE_INFO[stage].label : "Waiting for your interviewer"}</span>
      <span className="truncate font-medium sm:hidden">{stage ? STAGE_INFO[stage].short : "Waiting"}</span>
      <ol className="flex items-center gap-1" aria-label="Interview progress">
        {STAGES.map((s, i) => (
          <li
            key={s}
            title={STAGE_INFO[s].label}
            className={cn(
              "h-1.5 rounded-full transition-all",
              i < current && "w-1.5 bg-foreground/60",
              i === current && "w-4 bg-foreground",
              i > current && "w-1.5 bg-foreground/20",
            )}
          />
        ))}
      </ol>
      <span
        className={cn(
          "flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 font-mono text-xs tabular-nums",
          left !== null && left <= 15 && "bg-foreground text-background",
        )}
        aria-label="Time left in this stage"
      >
        <Clock className="size-3" />
        {left === null ? "–:––" : left === 0 ? "Wrapping up" : formatTime(left)}
      </span>
    </div>
  );
}

/** Thin bar along the top of the call window showing how much of the stage has passed. */
export function StageProgress({ startedAt, durationSec }: { startedAt: number | null; durationSec: number }) {
  const left = useCountdown(startedAt, durationSec);
  const progress = left !== null && durationSec ? 1 - left / durationSec : 0;
  return (
    <div className="absolute inset-x-0 top-0 h-0.5 bg-foreground/10">
      <div className="h-full bg-foreground transition-[width] duration-1000 ease-linear" style={{ width: `${progress * 100}%` }} />
    </div>
  );
}
