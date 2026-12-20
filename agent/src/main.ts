import { AGENT_NAME, CandidateProfileSchema, DEFAULT_TIMINGS } from "@jobnova/shared";
import { type JobContext, ServerOptions, cli, defineAgent, log, voice } from "@livekit/agents";
import * as google from "@livekit/agents-plugin-google";
import { fileURLToPath } from "node:url";
import { config } from "./config.ts";
import { ensureGoogleCredentials } from "./google-auth.ts";
import { startAvatar } from "./avatar.ts";
import { attachSessionLogging } from "./session-logging.ts";
import { greetingInstructions, interviewerInstructions } from "./prompts.ts";

ensureGoogleCredentials(config.google);

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const logger = log().child({ jobId: ctx.job.id });

    // The token route sends the candidate profile as dispatch metadata.
    let metadata: unknown;
    try {
      metadata = JSON.parse(ctx.job.metadata || "{}");
    } catch {
      metadata = {};
    }
    const parsed = CandidateProfileSchema.safeParse(metadata);
    if (!parsed.success) {
      logger.error({ issues: parsed.error.issues.map((i) => i.path.join(".")) }, "invalid candidate metadata");
      ctx.shutdown("invalid candidate metadata");
      return;
    }
    const candidate = parsed.data;

    const session = new voice.AgentSession({
      llm: new google.realtime.RealtimeModel({
        vertexai: true,
        project: config.google.project,
        location: config.google.location,
        model: config.google.model,
        voice: config.google.voice,
      }),
      // Gemini Live decides when the candidate's turn ends (server-side VAD), so don't
      // build LiveKit's local turn-detector model.
      turnHandling: { turnDetection: "realtime_llm" },
    });
    attachSessionLogging(session, logger);

    // End the job when the session ends (candidate left, error, or the hard cap below).
    session.on(voice.AgentSessionEventTypes.Close, (ev) => {
      logger.info({ reason: ev.reason }, "session closed");
      ctx.shutdown("session closed");
    });
    const maxSession = setTimeout(() => {
      logger.warn({ maxSessionSec: DEFAULT_TIMINGS.maxSessionSec }, "max session length reached");
      ctx.shutdown("max session length");
    }, DEFAULT_TIMINGS.maxSessionSec * 1000);
    ctx.addShutdownCallback(async () => clearTimeout(maxSession));

    await ctx.connect();
    const avatar = await startAvatar(session, ctx.room, config.tavus, logger);

    await session.start({
      agent: new voice.Agent({ instructions: interviewerInstructions(candidate) }),
      room: ctx.room,
    });
    logger.info(
      {
        room: ctx.room.name,
        model: config.google.model,
        location: config.google.location,
        avatar: avatar ? "tavus" : "none",
      },
      "interview started",
    );

    session.generateReply({ instructions: greetingInstructions(candidate) });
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
