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

/**
 * Starts the Tavus avatar and waits for it to join the room. The avatar receives the
 * interviewer's audio from Gemini and publishes lip-synced video + audio for the candidate.
 *
 * Must run after ctx.connect() and before session.start(). If Tavus fails (bad pal, no
 * credits, join timeout) the avatar is torn down and the session's audio output is reset,
 * so session.start() falls back to plain voice and the interview still works.
 */
export async function startAvatar(
  session: voice.AgentSession,
  room: Room,
  tavusConfig: AgentConfig["tavus"],
  logger: Logger,
): Promise<tavus.AvatarSession | null> {
  if (!tavusConfig.enabled) return null;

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
      { conversationId: avatar.conversationId, joinMs: Math.round(performance.now() - started) },
      "avatar joined",
    );
    return avatar;
  } catch (error) {
    logger.error(
      {
        error: error instanceof Error ? error.message : String(error),
        hint: "check TAVUS_PAL_ID is an echo pal with LiveKit transport (or leave it empty), TAVUS_FACE_ID, and Tavus credits",
      },
      "avatar unavailable, continuing voice-only",
    );
    await avatar.aclose().catch(() => {});
    // avatar.start() may already have pointed the session's audio at the avatar.
    session.output.audio = null;
    return null;
  }
}
