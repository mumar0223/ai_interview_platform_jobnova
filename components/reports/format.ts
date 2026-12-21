import { GRADED_STAGES, type ReportVerdict } from "@jobnova/shared";
import type { InterviewRecord } from "@/lib/interview-db";

export const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function durationLabel(record: InterviewRecord): string {
  const end = record.endedAt ?? record.updatedAt;
  const min = Math.max(1, Math.round((end - record.createdAt) / 60_000));
  return `${min} min`;
}

/** What the list and report show as the interview's state. */
export function statusLabel(record: InterviewRecord): string {
  if (record.report?.status === "done") return "Graded";
  if (record.report?.status === "failed") return "Grading failed";
  if (record.status === "live") return "Interrupted";
  return "Not graded yet";
}

export function verdictBadgeVariant(verdict: ReportVerdict): "default" | "secondary" | "outline" {
  return verdict === "ready" ? "default" : verdict === "almost" ? "secondary" : "outline";
}

export const ROUND_COUNT = GRADED_STAGES.length;

/** File-name-safe slug for downloads, e.g. "jobnova-report-backend-engineer-2026-12-21". */
export function reportFileName(record: InterviewRecord): string {
  const role = (record.profile.normalizedRole || record.profile.targetRole).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const day = new Date(record.createdAt).toISOString().slice(0, 10);
  return `jobnova-report-${role || "interview"}-${day}`;
}
