// Shared between the Next.js app and the agent worker.
// Keep this file free of relative imports and TS-only syntax (enums, namespaces) so Node can
// run it with native type stripping and Next.js can bundle it as-is.
import { z } from "zod";

/** LiveKit agent name used for explicit dispatch from the token route. */
export const AGENT_NAME = "jobnova-interviewer";

/** The interview: a short intro, three rounds, then a wrap-up. */
export const STAGES = ["intro", "experience", "technical", "coding", "wrapup"] as const;
export type InterviewStage = (typeof STAGES)[number];

export const STAGE_INFO: Record<InterviewStage, { label: string; short: string }> = {
  intro: { label: "Introduction", short: "Intro" },
  experience: { label: "Round 1 · Past experience", short: "Experience" },
  technical: { label: "Round 2 · Technical concepts", short: "Technical" },
  coding: { label: "Round 3 · Live coding", short: "Coding" },
  wrapup: { label: "Wrap-up", short: "Wrap-up" },
};

/** Seconds per stage. "quick" is for demos and recordings; "test" for automated tests. */
export const STAGE_DURATIONS = {
  standard: { intro: 120, experience: 300, technical: 300, coding: 600, wrapup: 60 },
  quick: { intro: 60, experience: 120, technical: 120, coding: 240, wrapup: 45 },
  test: { intro: 35, experience: 40, technical: 40, coding: 45, wrapup: 25 },
} as const satisfies Record<string, Record<InterviewStage, number>>;
export type InterviewPace = keyof typeof STAGE_DURATIONS;

/** Paces a candidate can pick in the setup form. */
export const PACE_OPTIONS = {
  standard: "Full interview (~23 min)",
  quick: "Quick demo (~10 min)",
} as const;

/** Hard cap on one interview session, to bound Gemini and Tavus usage. */
export const MAX_SESSION_SEC = 1800;

/**
 * Participant attributes the agent publishes so the UI can follow the interview.
 * The UI starts its countdown when it sees a stage change, using the duration, so a clock
 * difference between the agent host and the browser doesn't skew the timer.
 */
export const ATTRIBUTES = {
  /** An InterviewStage, or "ended" once the interview is over. */
  stage: "interview.stage",
  stageDurationSec: "interview.stageDurationSec",
  /** JSON CodingProblem, set when Round 3 starts. */
  problem: "interview.problem",
} as const;

export type CodingProblem = {
  id: number;
  slug: string;
  title: string;
  difficulty: "Easy" | "Medium" | "Hard";
  url: string;
  topics: string[];
};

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
  pace: z.enum(["standard", "quick"]).optional(),
  resume: z
    .string()
    .trim()
    .max(4000, "Keep the resume summary under 4000 characters")
    .optional()
    .transform((v) => (v ? v : undefined)),
});
export type CandidateProfile = z.infer<typeof CandidateProfileSchema>;

/** What the token route sends the agent: the profile plus the role as the role check normalized it. */
export const DispatchMetadataSchema = CandidateProfileSchema.extend({
  normalizedRole: z.string().max(120).optional(),
});
export type DispatchMetadata = z.infer<typeof DispatchMetadataSchema>;
