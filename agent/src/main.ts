import { AGENT_NAME } from "@jobnova/shared";
import { type JobContext, ServerOptions, cli, defineAgent, log } from "@livekit/agents";
import { fileURLToPath } from "node:url";
import { config } from "./config.ts";
import { ensureGoogleCredentials } from "./google-auth.ts";

ensureGoogleCredentials(config.google);

export default defineAgent({
  entry: async (ctx: JobContext) => {
    await ctx.connect();
    const logger = log().child({ room: ctx.room.name });
    logger.info("interviewer joined the room");

    const candidate = await ctx.waitForParticipant();
    logger.info({ participant: candidate.identity }, "candidate joined");

    // Phase 1: Gemini Live session. Phase 2: Tavus avatar. Phase 3: interview stages.
  },
});

// Explicit dispatch only: the agent joins rooms that the token route dispatches it to.
cli.runApp(
  new ServerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: AGENT_NAME,
    wsURL: config.livekit.url,
    apiKey: config.livekit.apiKey,
    apiSecret: config.livekit.apiSecret,
  }),
);
