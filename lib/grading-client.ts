"use client";

import {
  type FinalReport,
  GRADED_STAGES,
  type GradedStage,
  type ReportRequest,
  type RoundGradeRequest,
  type RoundNotes,
  type TranscriptLine,
  overallScore,
  reportVerdict,
} from "@jobnova/shared";
import { type InterviewRecord, getInterview, updateInterview } from "@/lib/interview-db";

/** Gemini's transcript of a turn can arrive a few seconds after the stage changes. */
export const ROUND_SETTLE_MS = 5000;

const inflight = new Map<string, Promise<void>>();

/** Once per key at a time: a second caller waits for the run already going. */
function once(key: string, run: () => Promise<void>): Promise<void> {
  let pending = inflight.get(key);
  if (!pending) {
    pending = run().finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  return pending;
}

/** Start and end (ms) of a stage, or null if the interview never got there. */
function stageWindow(record: InterviewRecord, stage: GradedStage): { start: number; end: number } | null {
  const i = record.stages.findIndex((s) => s.stage === stage);
  if (i === -1) return null;
  const next = record.stages[i + 1];
  return { start: record.stages[i]!.at, end: next ? next.at : (record.endedAt ?? Date.now()) };
}

/** The round's transcript, with consecutive lines from the same speaker merged. */
function linesFor(record: InterviewRecord, stage: GradedStage): TranscriptLine[] {
  const window = stageWindow(record, stage);
  if (!window) return [];
  const out: TranscriptLine[] = [];
  for (const line of record.transcript) {
    if (line.at < window.start || line.at >= window.end) continue;
    const speaker = line.fromCandidate ? "candidate" : "interviewer";
    const last = out.at(-1);
    if (last && last.speaker === speaker && last.text.length < 3500) last.text = `${last.text} ${line.text}`;
    else out.push({ speaker, text: line.text.slice(0, 4000) });
  }
  return out.slice(-300);
}

function submissionsFor(record: InterviewRecord) {
  return record.submissions.slice(-10).map((s) => ({ code: s.code, review: s.review }));
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
  return json;
}

/** Quick notes for one finished round (lite model). Saves the result; never throws. */
export function gradeRound(id: string, stage: GradedStage): Promise<void> {
  return once(`${id}:${stage}`, async () => {
    const record = await getInterview(id);
    if (!record || record.rounds[stage]?.status === "done") return;
    const window = stageWindow(record, stage);
    const transcript = linesFor(record, stage);
    if (!window || transcript.length === 0) return;
    const planned = record.stages.find((s) => s.stage === stage)?.durationSec ?? 0;
    const request: RoundGradeRequest = {
      stage,
      profile: record.profile,
      elapsedSec: Math.min(3600, (window.end - window.start) / 1000),
      plannedSec: Math.min(3600, planned),
      transcript,
      problem: stage === "coding" ? (record.problem ?? undefined) : undefined,
      submissions: stage === "coding" ? submissionsFor(record) : [],
    };
    try {
      const { notes } = await post<{ notes: RoundNotes }>("/api/grade/round", request);
      await updateInterview(id, (r) => ({ ...r, rounds: { ...r.rounds, [stage]: { status: "done", notes, at: Date.now() } } }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await updateInterview(id, (r) => ({ ...r, rounds: { ...r.rounds, [stage]: { status: "failed", error: message, at: Date.now() } } }));
    }
  });
}

/** The rounds the interview reached that have something to grade. */
export function reachedRounds(record: InterviewRecord): GradedStage[] {
  return GRADED_STAGES.filter((stage) => linesFor(record, stage).length > 0);
}

/**
 * Makes sure every reached round has notes, then writes the detailed report (Gemini Flash) and
 * saves it. A round whose notes failed is still graded by the final model from its transcript.
 */
export function gradeInterview(id: string): Promise<void> {
  return once(`${id}:report`, async () => {
    let record = await getInterview(id);
    if (!record || record.report?.status === "done") return;
    await Promise.all(reachedRounds(record).map((stage) => gradeRound(id, stage)));
    record = (await getInterview(id))!;

    const rounds = reachedRounds(record);
    const request: ReportRequest = {
      profile: record.profile,
      endedEarly: record.status === "left",
      rounds: rounds.map((stage) => {
        const result = record!.rounds[stage];
        return { stage, notes: result?.status === "done" ? result.notes : undefined, transcript: linesFor(record!, stage) };
      }),
      problem: rounds.includes("coding") ? (record.problem ?? undefined) : undefined,
      submissions: rounds.includes("coding") ? submissionsFor(record) : [],
    };
    try {
      const { report } = await post<{ report: FinalReport }>("/api/grade/report", request);
      const scores = Object.fromEntries(report.rounds.map((r) => [r.stage, r.score]));
      const overall = overallScore(scores);
      const complete = GRADED_STAGES.every((s) => s in scores);
      await updateInterview(id, (r) => ({
        ...r,
        report: { status: "done", report, overall, verdict: reportVerdict(overall, complete), at: Date.now() },
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await updateInterview(id, (r) => ({ ...r, report: { status: "failed", error: message, at: Date.now() } }));
    }
  });
}

/** Clears a failed (or finished) report so it can be written again. */
export async function regradeInterview(id: string): Promise<void> {
  await updateInterview(id, (r) => {
    const rounds = Object.fromEntries(Object.entries(r.rounds).filter(([, v]) => v?.status === "done"));
    return { ...r, rounds, report: undefined };
  });
  await gradeInterview(id);
}
