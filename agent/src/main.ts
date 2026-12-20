import { AGENT_NAME, DispatchMetadataSchema, MAX_SESSION_SEC, STAGE_DURATIONS } from "@jobnova/shared";
import { type JobContext, ServerOptions, cli, defineAgent, log, voice } from "@livekit/agents";
import * as google from "@livekit/agents-plugin-google";
import { Behavior, EndSensitivity, StartSensitivity } from "@google/genai";
import { fileURLToPath } from "node:url";
import { startAvatar } from "./avatar.ts";
import { config } from "./config.ts";
import { ensureGoogleCredentials } from "./google-auth.ts";
import { InterviewController } from "./interview.ts";
import { attachSessionLogging } from "./session-logging.ts";
import { CandidateVision } from "./vision.ts";

ensureGoogleCredentials(config.google);

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const logger = log().child({ jobId: ctx.job.id });

    // The token route sends the candidate profile (already role-checked) as dispatch metadata.
    let metadata: unknown;
    try {
      metadata = JSON.parse(ctx.job.metadata || "{}");
    } catch {
      metadata = {};
    }
    const parsed = DispatchMetadataSchema.safeParse(metadata);
    if (!parsed.success) {
      logger.error({ issues: parsed.error.issues.map((i) => i.path.join(".")) }, "invalid candidate metadata");
      ctx.shutdown("invalid candidate metadata");
      return;
    }
    const candidate = parsed.data;
    const pace = config.pace === "test" ? "test" : (candidate.pace ?? config.pace);

    const session = new voice.AgentSession({
      llm: new google.realtime.RealtimeModel({
        vertexai: true,
        project: config.google.project,
        location: config.google.location,
        model: config.google.model,
        voice: config.google.voice,
        // proactivity makes the plugin default to v1alpha, which Vertex Live doesn't serve.
        apiVersion: "v1beta1",
        // The plugin defaults 3.8 models to NON_BLOCKING tools, whose `willContinue` responses
        // Vertex rejects (closes the session with 1007). BLOCKING works on Vertex.
        toolBehavior: Behavior.BLOCKING,
        // Lets Gemini stay silent on input that isn't meant for it (echo, "okay", background noise).
        proactivity: true,
        // Audio+video sessions are capped at 2 minutes without compression.
        contextWindowCompression: { slidingWindow: {} },
        realtimeInputConfig: {
          automaticActivityDetection: {
            // Fewer false starts from noise or echo; end the candidate's turn promptly.
            startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
            endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_HIGH,
            silenceDurationMs: 600,
          },
        },
      }),
      // Gemini Live decides when the candidate's turn ends (server-side VAD).
      turnHandling: { turnDetection: "realtime_llm" },
    });
    attachSessionLogging(session, logger);

    // End the job when the session ends (candidate left, error, or the hard cap below).
    session.on(voice.AgentSessionEventTypes.Close, (ev) => {
      logger.info({ reason: ev.reason }, "session closed");
      ctx.shutdown("session closed");
    });
    const maxSession = setTimeout(() => {
      logger.warn({ maxSessionSec: MAX_SESSION_SEC }, "max session length reached");
      ctx.shutdown("max session length");
    }, MAX_SESSION_SEC * 1000);

    await ctx.connect();
    const avatar = await startAvatar(session, ctx.room, config.tavus, logger);

    const controller = new InterviewController({
      session,
      room: ctx.room,
      candidate,
      durations: STAGE_DURATIONS[pace],
      logger,
      onFinished: () => ctx.shutdown("interview finished"),
      forcedProblem: config.codingProblem,
    });
    const vision = new CandidateVision(session, ctx.room, logger);
    ctx.addShutdownCallback(async () => {
      clearTimeout(maxSession);
      controller.dispose();
      await vision.close();
    });

    await session.start({ agent: controller.firstAgent(), room: ctx.room });
    logger.info(
      {
        room: ctx.room.name,
        model: config.google.model,
        location: config.google.location,
        avatar: avatar ? "tavus" : "none",
        pace,
        role: candidate.normalizedRole ?? candidate.targetRole,
      },
      "interview started",
    );

    const participant = await ctx.waitForParticipant();
    controller.watchCandidate(participant.identity);
    vision.start(participant.identity);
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
