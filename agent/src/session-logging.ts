import { voice } from "@livekit/agents";

type Logger = { info: (obj: object, msg: string) => void; debug: (obj: object, msg: string) => void };

/**
 * Session logging for debugging and latency reports.
 *
 * With Gemini Live, end-of-turn is detected server-side, so the agent never sees a precise
 * "candidate stopped speaking" moment. True end-to-end latency (candidate stops -> interviewer
 * audio arrives) is measured from the candidate's side by `npm run smoke -w @jobnova/agent`.
 */
export function attachSessionLogging(session: voice.AgentSession, logger: Logger): void {
  session.on(voice.AgentSessionEventTypes.MetricsCollected, ({ metrics }) => {
    if (metrics.type === "realtime_model_metrics") {
      // durationMs: how long Gemini took to stream the whole reply.
      logger.info({ replyStreamMs: Math.round(metrics.durationMs) }, "gemini reply");
    }
  });

  session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
    logger.debug({ from: ev.oldState, to: ev.newState }, "agent state");
  });

  // Transcripts are personal data: keep them at debug level (visible in dev only).
  session.on(voice.AgentSessionEventTypes.ConversationItemAdded, ({ item }) => {
    if (item.type === "message") {
      logger.debug({ role: item.role, text: item.textContent }, "conversation");
    }
  });
}
