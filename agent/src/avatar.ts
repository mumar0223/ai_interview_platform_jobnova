import type { voice } from "@livekit/agents";
import * as tavus from "@livekit/agents-plugin-tavus";
import type { Room } from "@livekit/rtc-node";
import type { AgentConfig } from "./config.ts";

type Logger = {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
};

const AVATAR_JOIN_TIMEOUT_MS = 25_000;

export type AvatarResult = {
  avatar: tavus.AvatarSession | null;
  /** "ok", "off", or a short reason the candidate can read ("Tavus: out of credits (402)"). */
  status: string;
};

/** What Tavus said, without anything secret: status code and its message. */
function describe(error: unknown): { message: string; statusCode?: number; tavus?: string } {
  const e = error as { message?: string; statusCode?: number; body?: unknown };
  let body: unknown = e?.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      // plain text
    }
  }
  let tavusMessage: string | undefined;
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    const m = b.message ?? b.error ?? b.detail;
    if (typeof m === "string") tavusMessage = m.slice(0, 200);
  } else if (typeof body === "string") {
    tavusMessage = body.trim().slice(0, 200);
  }
  return { message: e?.message ?? String(error), statusCode: e?.statusCode, tavus: tavusMessage };
}

function reasonFor(d: ReturnType<typeof describe>): string {
  if (d.statusCode === 402) return "Tavus: out of credits (402)";
  if (d.statusCode === 401 || d.statusCode === 403) return `Tavus: API key not accepted (${d.statusCode})`;
  if (d.statusCode === 429) return "Tavus: too many conversations at once (429)";
  if (d.tavus) return `Tavus: ${d.tavus}${d.statusCode ? ` (${d.statusCode})` : ""}`;
  if (d.statusCode) return `Tavus error ${d.statusCode}`;
  return /timed? ?out|timeout/i.test(d.message) ? "Tavus avatar didn't join in time" : "Tavus is unavailable";
}

/** Worth one more try: rate limits, server errors, bad gateway replies, join timeouts. */
function retryable(d: ReturnType<typeof describe>): boolean {
  if (d.statusCode !== undefined) return d.statusCode === 429 || d.statusCode >= 500;
  return true;
}

/**
 * Starts the Tavus avatar and waits for it to join the room. The avatar receives the
 * interviewer's audio from Gemini and publishes lip-synced video + audio for the candidate.
 *
 * Must run after ctx.connect() and before session.start(). On a temporary failure it tries once
 * more; if Tavus still fails (no credits, bad pal, join timeout) the avatar is torn down and the
 * session's audio output reset, so session.start() falls back to plain voice. The reason is logged
 * with Tavus's status code and message, and returned so the call can show it.
 */
export async function startAvatar(
  session: voice.AgentSession,
  room: Room,
  tavusConfig: AgentConfig["tavus"],
  logger: Logger,
): Promise<AvatarResult> {
  if (!tavusConfig.enabled) return { avatar: null, status: "off" };

  let last: ReturnType<typeof describe> | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const avatar = new tavus.AvatarSession({
      apiKey: tavusConfig.apiKey,
      faceId: tavusConfig.faceId,
      palId: tavusConfig.palId,
      avatarParticipantName: "Interviewer",
    });
    const started = performance.now();
    try {
      await avatar.start(session, room);
      await avatar.waitForJoin({ timeout: AVATAR_JOIN_TIMEOUT_MS });
      logger.info(
        { conversationId: avatar.conversationId, joinMs: Math.round(performance.now() - started), attempt },
        "avatar joined",
      );
      return { avatar, status: "ok" };
    } catch (error) {
      last = describe(error);
      logger.error(
        {
          attempt,
          error: last.message,
          statusCode: last.statusCode,
          tavus: last.tavus,
          hint: "check Tavus credits, TAVUS_FACE_ID, and that TAVUS_PAL_ID is an echo pal with LiveKit transport (or leave it empty)",
        },
        "avatar failed to start",
      );
      await avatar.aclose().catch(() => {});
      // avatar.start() may already have pointed the session's audio at the avatar.
      session.output.audio = null;
      if (attempt === 1 && retryable(last)) await new Promise((r) => setTimeout(r, 1500));
      else break;
    }
  }
  const status = last ? reasonFor(last) : "Tavus is unavailable";
  logger.warn({ status }, "continuing voice-only");
  return { avatar: null, status };
}
