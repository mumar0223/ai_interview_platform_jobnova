"use client";

import type {
  CodeReview,
  CodeReviewUpdate,
  CodingProblem,
  FinalReport,
  GradedStage,
  InterviewStage,
  ReportVerdict,
  RoundNotes,
  SavedProfile,
} from "@jobnova/shared";
import { type DBSchema, type IDBPDatabase, openDB } from "idb";

export type SavedStage = { stage: InterviewStage; at: number; durationSec: number };
export type SavedLine = { id: string; fromCandidate: boolean; text: string; at: number };
export type SavedSubmission = { id: string; at: number; code: string; status?: CodeReviewUpdate["status"]; review?: CodeReview };

export type RoundResult =
  | { status: "done"; notes: RoundNotes; at: number }
  | { status: "failed"; error: string; at: number };

export type ReportResult =
  | { status: "done"; report: FinalReport; overall: number; verdict: ReportVerdict; at: number }
  | { status: "failed"; error: string; at: number };

/** Everything about one interview, kept only in this browser. The resume is never saved. */
export type InterviewRecord = {
  id: string;
  createdAt: number;
  updatedAt: number;
  /** "live" while the call is on; "finished" after the goodbye; "left" if the candidate ended it early. */
  status: "live" | "finished" | "left";
  /** When the call ended. */
  endedAt?: number;
  profile: SavedProfile;
  problem: CodingProblem | null;
  stages: SavedStage[];
  transcript: SavedLine[];
  submissions: SavedSubmission[];
  rounds: Partial<Record<GradedStage, RoundResult>>;
  report?: ReportResult;
};

interface InterviewDb extends DBSchema {
  interviews: { key: string; value: InterviewRecord; indexes: { createdAt: number } };
}

let dbPromise: Promise<IDBPDatabase<InterviewDb>> | null = null;

function db(): Promise<IDBPDatabase<InterviewDb>> {
  dbPromise ??= openDB<InterviewDb>("jobnova", 1, {
    upgrade(database) {
      const store = database.createObjectStore("interviews", { keyPath: "id" });
      store.createIndex("createdAt", "createdAt");
    },
  });
  // Ask the browser not to clear saved reports when it runs low on space (best effort).
  void navigator.storage?.persist?.().catch(() => {});
  return dbPromise;
}

export async function getInterview(id: string): Promise<InterviewRecord | undefined> {
  return (await db()).get("interviews", id);
}

/** Newest first. */
export async function listInterviews(): Promise<InterviewRecord[]> {
  const all = await (await db()).getAllFromIndex("interviews", "createdAt");
  return all.reverse();
}

export async function putInterview(record: InterviewRecord): Promise<void> {
  await (await db()).put("interviews", record);
  notify(record.id);
}

/**
 * Read-modify-write in one transaction, so the recorder (transcript) and the grader (scores)
 * never overwrite each other's changes.
 */
export async function updateInterview(id: string, change: (record: InterviewRecord) => InterviewRecord): Promise<InterviewRecord | undefined> {
  const tx = (await db()).transaction("interviews", "readwrite");
  const current = await tx.store.get(id);
  if (!current) {
    await tx.done;
    return undefined;
  }
  const next = { ...change(current), updatedAt: Date.now() };
  await tx.store.put(next);
  await tx.done;
  notify(id);
  return next;
}

export async function deleteInterview(id: string): Promise<void> {
  await (await db()).delete("interviews", id);
  notify(id);
}

export async function clearInterviews(): Promise<void> {
  await (await db()).clear("interviews");
  notify("*");
}

// ---- Change notifications (this tab and other tabs) ----------------------------------------

type Listener = (id: string) => void;
const listeners = new Set<Listener>();
let channel: BroadcastChannel | null = null;

function getChannel(): BroadcastChannel | null {
  if (!channel && typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel("jobnova-interviews");
    channel.onmessage = (e: MessageEvent<string>) => {
      for (const l of listeners) l(e.data);
    };
  }
  return channel;
}

function notify(id: string): void {
  for (const l of listeners) l(id);
  getChannel()?.postMessage(id);
}

/** Calls `listener` with the id of any interview that changes ("*" when all were cleared). */
export function subscribeInterviews(listener: Listener): () => void {
  listeners.add(listener);
  getChannel();
  return () => listeners.delete(listener);
}
