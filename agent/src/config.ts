import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// Local dev: read the app's root env files (my-app/.env.local, then my-app/.env).
// process.loadEnvFile never overrides variables that are already set, so real
// environment variables on a host always win over these files.
for (const name of [".env.local", ".env"]) {
  const path = fileURLToPath(new URL(`../../${name}`, import.meta.url));
  if (existsSync(path)) process.loadEnvFile(path);
}

const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const required = z.string().trim().min(1, "is required");
const optional = z.preprocess(blankToUndefined, z.string().trim().min(1).optional());

const EnvSchema = z
  .object({
    LIVEKIT_URL: required.regex(/^wss?:\/\//, "must start with wss:// or ws://"),
    LIVEKIT_API_KEY: required,
    LIVEKIT_API_SECRET: required,

    GOOGLE_VERTEX_PROJECT: required,
    LIVE_VOICE_LOCATION: z.preprocess(blankToUndefined, z.string().default("asia-south1")),
    LIVE_VOICE_MODEL: z.preprocess(blankToUndefined, z.string().default("gemini-3.8-live")),
    LIVE_VOICE_NAME: z.preprocess(blankToUndefined, z.string().default("Puck")),
    // Either a key file path, or the service-account email + private key (same as the sample app).
    GOOGLE_APPLICATION_CREDENTIALS: optional,
    GOOGLE_CLIENT_EMAIL: optional,
    GOOGLE_PRIVATE_KEY: optional,

    // Set AVATAR_ENABLED=false to run voice-only (saves Tavus minutes while developing).
    AVATAR_ENABLED: z.preprocess(
      blankToUndefined,
      z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
    ),
    TAVUS_API_KEY: optional,
    TAVUS_FACE_ID: optional,
    // Must be an "echo" pal with LiveKit transport; leave empty to use LiveKit's stock pal.
    TAVUS_PAL_ID: optional,
    // Tests: a stand-in avatar instead of Tavus (no Tavus minutes), which can leave mid-call
    // after AVATAR_FAKE_LEAVE_SEC to test the switch to voice only.
    AVATAR_FAKE: z.preprocess(
      blankToUndefined,
      z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
    ),
    AVATAR_FAKE_LEAVE_SEC: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).optional()),

    // Stage lengths: "standard" (~23 min) or "quick" (~10 min, for demos and recordings).
    // "test" (~3 min) forces short stages for automated tests, overriding the candidate's choice.
    INTERVIEW_PACE: z.preprocess(blankToUndefined, z.enum(["standard", "quick", "test"]).default("standard")),
    // Optional LeetCode slug to always use in Round 3 (for demos and tests), e.g. "two-sum".
    CODING_PROBLEM: optional,
    // The candidate's turn opens this long after the interviewer stops, so the tail of its own
    // echo can't be heard as an answer.
    ECHO_TAIL_MS: z.preprocess(blankToUndefined, z.coerce.number().int().min(0).max(2000).default(600)),
    // Dev only: save each candidate turn here as a WAV file, exactly as Gemini got it.
    TURN_AUDIO_DIR: optional,

    // Submitted Round 3 code is reviewed by a separate text model (Live only watches the screen).
    REVIEW_MODEL: z.preprocess(blankToUndefined, z.string().default("gemini-3.8-flash")),
    REVIEW_LOCATION: z.preprocess(blankToUndefined, z.string().default("global")),
    // How hard the reviewer thinks: MEDIUM took ~4-5 s per review, HIGH ~5-7 s, LOW ~2-3 s.
    REVIEW_THINKING: z.preprocess(blankToUndefined, z.enum(["LOW", "MEDIUM", "HIGH"]).default("MEDIUM")),
    // Small fast model that picks the avatar's facial expression for each reply.
    EMOTION_MODEL: z.preprocess(blankToUndefined, z.string().default("gemini-3.5-flash-lite")),
    EMOTION_LOCATION: z.preprocess(blankToUndefined, z.string().default("global")),
  })
  .refine(
    (e) => e.GOOGLE_APPLICATION_CREDENTIALS || (e.GOOGLE_CLIENT_EMAIL && e.GOOGLE_PRIVATE_KEY),
    {
      path: ["GOOGLE_CLIENT_EMAIL"],
      message: "set GOOGLE_CLIENT_EMAIL + GOOGLE_PRIVATE_KEY, or GOOGLE_APPLICATION_CREDENTIALS",
    },
  )
  .refine((e) => !e.AVATAR_ENABLED || e.AVATAR_FAKE || e.TAVUS_API_KEY, {
    path: ["TAVUS_API_KEY"],
    message: "is required when AVATAR_ENABLED is true",
  })
;

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  // Report variable names and rules only, never values.
  const problems = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
  throw new Error(`Invalid agent environment:\n${problems.join("\n")}`);
}
const env = parsed.data;

export const config = {
  livekit: {
    url: env.LIVEKIT_URL,
    apiKey: env.LIVEKIT_API_KEY,
    apiSecret: env.LIVEKIT_API_SECRET,
  },
  google: {
    project: env.GOOGLE_VERTEX_PROJECT,
    location: env.LIVE_VOICE_LOCATION,
    model: env.LIVE_VOICE_MODEL,
    voice: env.LIVE_VOICE_NAME,
    credentialsFile: env.GOOGLE_APPLICATION_CREDENTIALS,
    clientEmail: env.GOOGLE_CLIENT_EMAIL,
    privateKey: env.GOOGLE_PRIVATE_KEY,
  },
  tavus: {
    enabled: env.AVATAR_ENABLED,
    apiKey: env.TAVUS_API_KEY,
    faceId: env.TAVUS_FACE_ID,
    palId: env.TAVUS_PAL_ID,
    fake: env.AVATAR_FAKE,
    fakeLeaveSec: env.AVATAR_FAKE_LEAVE_SEC,
  },
  pace: env.INTERVIEW_PACE,
  codingProblem: env.CODING_PROBLEM,
  floor: { echoTailMs: env.ECHO_TAIL_MS, audioDir: env.TURN_AUDIO_DIR },
  review: { model: env.REVIEW_MODEL, location: env.REVIEW_LOCATION, thinking: env.REVIEW_THINKING },
  emotion: { model: env.EMOTION_MODEL, location: env.EMOTION_LOCATION },
} as const;

export type AgentConfig = typeof config;
