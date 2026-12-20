"use client";

import { type InterviewStage, STAGE_INFO, STAGES } from "@jobnova/shared";
import { Check, Clock } from "lucide-react";
import { cn } from "@/lib/utils";
import { useCountdown } from "./use-interview-state";

function formatTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Intro → Round 1 → Round 2 → Round 3 → Wrap-up, with a countdown for the current stage. */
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
  const progress = left !== null && durationSec ? 1 - left / durationSec : 0;

  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-card p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">Current stage</p>
          <p className="truncate text-sm font-medium">{stage ? STAGE_INFO[stage].label : "Waiting for your interviewer"}</p>
        </div>
        <div
          className={cn(
            "flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-sm tabular-nums",
            left !== null && left <= 15 && "border-foreground/40",
          )}
          aria-label="Time left in this stage"
        >
          <Clock className="size-3.5 text-muted-foreground" />
          {left !== null ? formatTime(left) : "–:––"}
        </div>
      </div>

      <div className="h-1 overflow-hidden rounded-full bg-muted">
        <div className="h-full bg-foreground transition-[width] duration-1000 ease-linear" style={{ width: `${progress * 100}%` }} />
      </div>

      <ol className="grid grid-cols-5 gap-1.5">
        {STAGES.map((s, i) => (
          <li
            key={s}
            className={cn(
              "flex items-center justify-center gap-1 rounded-md px-1 py-1 text-[11px] font-medium",
              i < current && "text-muted-foreground",
              i === current && "bg-foreground text-background",
              i > current && "text-muted-foreground/60",
            )}
          >
            {i < current && <Check className="size-3" />}
            <span className="truncate">{STAGE_INFO[s].short}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
