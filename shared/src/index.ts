// Shared between the Next.js app and the agent worker.
// Keep this file free of relative imports and TS-only syntax (enums, namespaces) so Node can
// run it with native type stripping and Next.js can bundle it as-is.
import { z } from "zod";

/** LiveKit agent name used for explicit dispatch from the token route. */
export const AGENT_NAME = "jobnova-interviewer";

export const STAGES = ["intro", "experience", "closing"] as const;
export type InterviewStage = (typeof STAGES)[number];

export const STAGE_LABELS: Record<InterviewStage, string> = {
  intro: "Self-introduction",
  experience: "Past experience",
  closing: "Wrap-up",
};

/** Participant attributes the agent publishes so the UI can follow the interview. */
export const ATTRIBUTES = {
  stage: "interview.stage",
  stageStartedAt: "interview.stageStartedAt",
  stageDeadline: "interview.stageDeadline",
} as const;

export const SENIORITY_LEVELS = {
  entry: "Entry level (0–2 years)",
  mid: "Mid level (2–5 years)",
  senior: "Senior (5–8 years)",
  lead: "Lead / Staff (8+ years)",
} as const;
export type Seniority = keyof typeof SENIORITY_LEVELS;

/**
 * Candidate details from the setup form. The token route validates them and sends them to
 * the agent as dispatch metadata; the agent validates them again before using them.
 */
export const CandidateProfileSchema = z.object({
  name: z.string().trim().min(1, "Enter your name").max(80),
  targetRole: z.string().trim().min(2, "Enter the role you're interviewing for").max(120),
  seniority: z.enum(["entry", "mid", "senior", "lead"]).optional(),
  resume: z
    .string()
    .trim()
    .max(4000, "Keep the resume summary under 4000 characters")
    .optional()
    .transform((v) => (v ? v : undefined)),
});
export type CandidateProfile = z.infer<typeof CandidateProfileSchema>;

/** Stage timing defaults in seconds; the agent can override them from env. */
export const DEFAULT_TIMINGS = {
  introSoftLimitSec: 150,
  introHardLimitSec: 210,
  experienceLimitSec: 420,
  /** Hard cap on one interview session, to bound Gemini and Tavus usage. */
  maxSessionSec: 900,
} as const;
