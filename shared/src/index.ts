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
  test: { intro: 35, experience: 40, technical: 40, coding: 75, wrapup: 25 },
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
  /** JSON TurnState: who has the floor, and how long the candidate has to answer. */
  turn: "interview.turn",
  /** "ok", "off", or why the avatar isn't available (shown as a toast in the call). */
  avatar: "interview.avatar",
} as const;

/**
 * Who may speak. While the interviewer talks, nothing from the candidate's mic reaches the AI
 * (only a clear voice spike interrupts it). While the candidate answers, the AI can't talk.
 * `seconds` is how long the candidate has for this answer (null: no limit), counted by the UI
 * from when it sees the change; `seq` changes on every new turn.
 */
export type TurnState = { owner: "interviewer" | "candidate"; seconds: number | null; seq: number };

/** RPC the candidate's browser calls to end their answer ("Done" button or Space). */
export const RPC_DONE = "interview.done";
/** RPC the candidate's browser calls when they cut in while the interviewer talks. */
export const RPC_BARGE_IN = "interview.bargeIn";

/**
 * The candidate's microphone as Gemini hears it, recorded the way the reference app does: in the
 * browser, 16 kHz mono 16-bit PCM in 40 ms pieces, with only the browser's own echo
 * cancellation, noise suppression and auto gain. The pieces of one turn are sent raw (no
 * compression) as data packets to the agent, which passes them to Gemini unchanged.
 */
export const MIC_AUDIO = {
  /** Data-packet topic, browser → agent. */
  topic: "interview.mic",
  sampleRate: 16_000,
  /** 40 ms at 16 kHz. */
  chunkSamples: 640,
} as const;
/** Flag on the last piece of a turn, sent right before "Done". */
export const MIC_FINAL = 1;
const MIC_HEADER_BYTES = 8;
/** No packet carries more than 1 s of audio. */
const MIC_MAX_SAMPLES = 16_000;

/**
 * One piece of a turn: the turn's `TurnState.seq`, flags, then the samples. Little-endian, like
 * the Int16Array memory of every browser and Node platform this runs on.
 */
export function encodeMicPacket(seq: number, flags: number, pcm: Int16Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(MIC_HEADER_BYTES + pcm.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, seq, true);
  view.setUint32(4, flags, true);
  out.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), MIC_HEADER_BYTES);
  return out;
}

export function decodeMicPacket(data: Uint8Array): { seq: number; flags: number; pcm: Int16Array } | null {
  const bytes = data.byteLength - MIC_HEADER_BYTES;
  if (bytes < 0 || bytes % 2 !== 0 || bytes / 2 > MIC_MAX_SAMPLES) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // Copied so the samples are 2-byte aligned whatever the packet's offset.
  const samples = data.slice(MIC_HEADER_BYTES);
  return { seq: view.getUint32(0, true), flags: view.getUint32(4, true), pcm: new Int16Array(samples.buffer, 0, bytes / 2) };
}

/**
 * Tells a candidate cutting in ("wait, wait") apart from the interviewer's own voice coming back
 * through their speakers, and from steady noise. Fed ~20 ms frames of two levels in dBFS: the
 * candidate's mic and what's playing from the interviewer (the "far end").
 *
 * It learns how much of the far end leaks into the mic (the echo coupling) while the interviewer
 * talks, and only counts mic sound clearly above that expected echo (and above the room's noise
 * floor) as the candidate. Enough of it within a short window is a barge-in. Runs in the browser
 * (where both signals share one clock) and in the echo test.
 */
export class BargeInDetector {
  #marginDb: number;
  #minDb: number;
  /** Echo comes back within this long after the sound played. */
  #echoWindowMs = 600;
  #windowMs = 400;
  #needMs = 200;
  /** Echo level relative to the far end; starts pessimistic and is learned within a second or two. */
  #coupling = -12;
  #ratios: number[] = [];
  #noise: number[] = [];
  #far: { t: number; db: number }[] = [];
  #loud: { t: number; ms: number }[] = [];

  constructor(opts: { marginDb?: number; minDb?: number } = {}) {
    this.#marginDb = opts.marginDb ?? 10;
    this.#minDb = opts.minDb ?? -45;
  }

  get coupling(): number {
    return this.#coupling;
  }

  /**
   * One frame. `listening`: the interviewer has the floor, so a cut-in counts. Returns true at
   * the moment a barge-in is detected.
   */
  push(t: number, micDb: number, farDb: number, ms: number, listening: boolean): boolean {
    this.#far.push({ t, db: farDb });
    while (this.#far.length && t - this.#far[0]!.t > this.#echoWindowMs) this.#far.shift();
    let farMax = -120;
    for (const f of this.#far) if (f.db > farMax) farMax = f.db;
    const noiseFloor = percentileOf(this.#noise, 0.2) ?? -70;

    if (!listening) {
      if (farMax < -55) pushCapped(this.#noise, micDb, 250);
      this.#loud = [];
      return false;
    }

    const expectedEcho = farMax > -70 ? farMax + this.#coupling : -120;
    const threshold = Math.max(this.#minDb, noiseFloor + 15, expectedEcho + this.#marginDb);
    const loud = micDb >= threshold;
    if (!loud && farMax > -50) {
      pushCapped(this.#ratios, micDb - farMax, 150);
      if (this.#ratios.length >= 25) this.#coupling = Math.min(0, Math.max(-45, percentileOf(this.#ratios, 0.9)!));
    }

    this.#loud.push({ t, ms: loud ? ms : 0 });
    while (this.#loud.length && t - this.#loud[0]!.t > this.#windowMs) this.#loud.shift();
    let loudMs = 0;
    for (const f of this.#loud) loudMs += f.ms;
    if (loudMs >= this.#needMs) {
      this.#loud = [];
      return true;
    }
    return false;
  }
}

function pushCapped(list: number[], value: number, max: number): void {
  list.push(value);
  if (list.length > max) list.splice(0, list.length - max);
}

function percentileOf(list: number[], p: number): number | undefined {
  if (!list.length) return undefined;
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

/** Languages the interview can be held in. The report is always in English. */
export const INTERVIEW_LANGUAGES = {
  en: { label: "English", code: "en-US" },
  hi: { label: "Hindi", code: "hi-IN" },
  es: { label: "Spanish", code: "es-ES" },
  fr: { label: "French", code: "fr-FR" },
  de: { label: "German", code: "de-DE" },
  pt: { label: "Portuguese", code: "pt-BR" },
  ja: { label: "Japanese", code: "ja-JP" },
} as const;
export type InterviewLanguage = keyof typeof INTERVIEW_LANGUAGES;
const LANGUAGE_KEYS = Object.keys(INTERVIEW_LANGUAGES) as [InterviewLanguage, ...InterviewLanguage[]];

export type CodingProblem = {
  id: number;
  slug: string;
  title: string;
  difficulty: "Easy" | "Medium" | "Hard";
  url: string;
  topics: string[];
};

/** Text-stream topics between the candidate's browser and the agent. */
export const TOPICS = {
  /** Browser → agent: code the candidate submits for review (Round 3). */
  codeSubmission: "interview.code",
  /** Agent → browser: a CodeReviewUpdate as JSON. */
  codeReview: "interview.review",
} as const;
/** Stream attribute carrying the browser's id for a code submission, echoed in the review. */
export const SUBMISSION_ID_ATTRIBUTE = "interview.submissionId";
/** Longest code the candidate can submit for review. */
export const MAX_CODE_CHARS = 8000;

export const REVIEW_VERDICTS = {
  correct: "Looks correct",
  partially_correct: "Partly correct",
  incorrect: "Has a bug",
  incomplete: "Incomplete",
  not_code: "Not a solution",
} as const;
export type ReviewVerdict = keyof typeof REVIEW_VERDICTS;

const ReviewIssueSchema = z.object({
  kind: z.enum(["bug", "edge_case", "performance", "style"]),
  detail: z.string().max(400),
  location: z.string().max(200).default(""),
});

/** The code reviewer's full answer (Gemini Flash in the agent). */
export const CodeReviewSchema = z.object({
  verdict: z.enum(["correct", "partially_correct", "incorrect", "incomplete", "not_code"]),
  language: z.string().max(40).default("unknown"),
  summary: z.string().max(600),
  issues: z.array(ReviewIssueSchema).max(8).default([]),
  failingInput: z.string().max(300).default(""),
  expectedOutput: z.string().max(200).default(""),
  actualOutput: z.string().max(200).default(""),
  timeComplexity: z.string().max(60),
  spaceComplexity: z.string().max(60),
  optimal: z.boolean(),
  optimalApproach: z.string().max(300).default(""),
  followUpQuestion: z.string().max(300),
});
export type CodeReview = z.infer<typeof CodeReviewSchema>;

/**
 * Review status sent to the candidate's browser. During the interview the chat shows only the
 * verdict, complexity and issue count; the full review is saved for the final report.
 */
export type CodeReviewUpdate =
  | { id: string; status: "reviewing" }
  | { id: string; status: "rejected"; reason: string }
  | { id: string; status: "failed" }
  | {
      id: string;
      status: "done";
      verdict: ReviewVerdict;
      timeComplexity: string;
      spaceComplexity: string;
      issueCount: number;
      review: CodeReview;
    };

// ---- Grading ------------------------------------------------------------------------------

/** The parts of the interview that get a score. The wrap-up doesn't. */
export const GRADED_STAGES = ["intro", "experience", "technical", "coding"] as const;
export type GradedStage = (typeof GRADED_STAGES)[number];

/** How much each round counts toward the overall score. */
export const ROUND_WEIGHTS: Record<GradedStage, number> = {
  intro: 0.1,
  experience: 0.25,
  technical: 0.3,
  coding: 0.35,
};

export const REPORT_VERDICTS = {
  ready: "Ready to interview",
  almost: "Almost there",
  practice: "Needs more practice",
  incomplete: "Incomplete interview",
} as const;
export type ReportVerdict = keyof typeof REPORT_VERDICTS;

/** Overall score out of 100: the weighted average of the rounds that were reached. */
export function overallScore(scores: Partial<Record<GradedStage, number>>): number {
  let total = 0;
  let weight = 0;
  for (const stage of GRADED_STAGES) {
    const score = scores[stage];
    if (score === undefined) continue;
    total += score * ROUND_WEIGHTS[stage];
    weight += ROUND_WEIGHTS[stage];
  }
  return weight ? Math.round((total / weight) * 10) : 0;
}

export function reportVerdict(score: number, complete: boolean): ReportVerdict {
  if (!complete) return "incomplete";
  if (score >= 80) return "ready";
  if (score >= 60) return "almost";
  return "practice";
}

// Model output is trimmed and clamped rather than rejected: one bullet too many isn't worth a retry.
const text = (max: number) => z.string().transform((s) => s.trim().slice(0, max));
const list = (count: number, max = 300) =>
  z.array(z.string()).transform((items) => items.map((s) => s.trim().slice(0, max)).filter(Boolean).slice(0, count));
const bullets = list(4);
const score10 = z.number().transform((n) => Math.min(10, Math.max(0, Math.round(n))));

/** Quick notes on one round (cheap lite model, right after the round ends). */
export const RoundNotesSchema = z.object({
  score: score10,
  summary: text(600),
  strengths: bullets,
  improvements: bullets,
  /** Short verbatim quotes from the candidate that back up the score. */
  evidence: list(4),
});
export type RoundNotes = z.infer<typeof RoundNotesSchema>;

/** The detailed final report (Gemini Flash, after the interview). */
export const FinalReportSchema = z.object({
  headline: text(300),
  rounds: z
    .array(
      z.object({
        stage: z.enum(GRADED_STAGES),
        score: score10,
        summary: text(800),
        strengths: bullets,
        improvements: bullets,
      }),
    )
    .transform((rounds) => rounds.slice(0, 4)),
  communication: text(800),
  coding: text(1200),
  topStrengths: list(3),
  topImprovements: list(3),
  nextSteps: list(4),
});
export type FinalReport = z.infer<typeof FinalReportSchema>;

/** One transcript line as sent for grading. */
export const TranscriptLineSchema = z.object({
  speaker: z.enum(["candidate", "interviewer"]),
  text: z.string().max(4000),
});
export type TranscriptLine = z.infer<typeof TranscriptLineSchema>;

const SubmissionForGradingSchema = z.object({
  code: z.string().max(8000),
  review: CodeReviewSchema.optional(),
});

/** Saved profile: what the report needs about the candidate (never the resume). */
export const SavedProfileSchema = z.object({
  name: z.string().max(80),
  targetRole: z.string().max(120),
  normalizedRole: z.string().max(120),
  seniority: z.enum(["entry", "mid", "senior", "lead"]).optional(),
  pace: z.enum(["standard", "quick"]).optional(),
  style: z.enum(["friendly", "neutral", "tough"]).optional(),
  language: z.enum(LANGUAGE_KEYS).optional(),
});
export type SavedProfile = z.infer<typeof SavedProfileSchema>;

const ProblemSchema = z.object({
  id: z.number(),
  slug: z.string().max(120),
  title: z.string().max(200),
  difficulty: z.enum(["Easy", "Medium", "Hard"]),
  url: z.string().max(300),
  topics: z.array(z.string().max(60)).max(10),
});

export const RoundGradeRequestSchema = z.object({
  stage: z.enum(GRADED_STAGES),
  profile: SavedProfileSchema,
  /** Seconds the round lasted, and how long it was planned to last. */
  elapsedSec: z.number().min(0).max(3600),
  plannedSec: z.number().min(0).max(3600),
  transcript: z.array(TranscriptLineSchema).max(300),
  problem: ProblemSchema.optional(),
  submissions: z.array(SubmissionForGradingSchema).max(10).default([]),
});
export type RoundGradeRequest = z.infer<typeof RoundGradeRequestSchema>;

export const ReportRequestSchema = z.object({
  profile: SavedProfileSchema,
  endedEarly: z.boolean(),
  rounds: z
    .array(
      z.object({
        stage: z.enum(GRADED_STAGES),
        notes: RoundNotesSchema.optional(),
        transcript: z.array(TranscriptLineSchema).max(300),
      }),
    )
    .max(4),
  problem: ProblemSchema.optional(),
  submissions: z.array(SubmissionForGradingSchema).max(10).default([]),
});
export type ReportRequest = z.infer<typeof ReportRequestSchema>;

/** How the interviewer comes across. */
export const INTERVIEWER_STYLES = {
  friendly: "Friendly and encouraging",
  neutral: "Neutral, like most interviews",
  tough: "Tough and direct",
} as const;
export type InterviewerStyle = keyof typeof INTERVIEWER_STYLES;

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
  style: z.enum(["friendly", "neutral", "tough"]).optional(),
  language: z.enum(LANGUAGE_KEYS).optional(),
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
