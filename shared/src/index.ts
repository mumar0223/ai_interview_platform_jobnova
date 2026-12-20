// Shared between the Next.js app and the agent worker.
// Keep this file free of imports and TS-only syntax (enums, namespaces) so Node can
// run it with native type stripping and Next.js can bundle it as-is.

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

/** Candidate details sent from the setup form to the agent as dispatch metadata. */
export interface CandidateProfile {
  name: string;
  targetRole: string;
  resume?: string;
}

/** Stage timing defaults in seconds; the agent can override them from env. */
export const DEFAULT_TIMINGS = {
  introSoftLimitSec: 150,
  introHardLimitSec: 210,
  experienceLimitSec: 420,
} as const;
