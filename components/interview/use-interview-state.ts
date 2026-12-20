"use client";

import { useEffect, useState } from "react";

/** Seconds left in the current stage, updated every second. */
export function useCountdown(startedAt: number | null, durationSec: number): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [startedAt]);
  if (startedAt === null || !durationSec) return null;
  return Math.max(0, Math.round(durationSec - (Math.max(now, startedAt) - startedAt) / 1000));
}
