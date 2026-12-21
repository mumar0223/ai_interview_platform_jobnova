import { AGENT_NAME, DispatchMetadataSchema, MAX_SESSION_SEC, STAGE_DURATIONS } from "@jobnova/shared";
import { type JobContext, ServerOptions, cli, defineAgent, inference, log, voice } from "@livekit/agents";
import * as google from "@livekit/agents-plugin-google";
import * as aiCoustics from "@livekit/plugins-ai-coustics";
import { Behavior } from "@google/genai";
import { fileURLToPath } from "node:url";
import { startAvatar } from "./avatar.ts";
import { config } from "./config.ts";
import { fixGeminiTurnSignals } from "./gemini-turns.ts";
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
        apiVersion: "v1beta1",
        // The plugin defaults 3.8 models to NON_BLOCKING tools, whose `willContinue` responses
        // Vertex rejects (closes the session with 1007). BLOCKING works on Vertex.
        toolBehavior: Behavior.BLOCKING,
        // No proactivity: with LiveKit deciding turns, Gemini's "stay silent" mode answered
        // finished turns with a literal "<no speech>" instead of speaking.
        // Audio+video sessions are capped at 2 minutes without compression.
        contextWindowCompression: { slidingWindow: {} },
        // Gemini's own turn detection only counts silence, so a thinking pause ended the
        // candidate's turn (even at 1.5 s it cut a hesitant answer twice). LiveKit decides
        // turns instead (below) and tells Gemini when one starts and ends.
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      }),
      // Gemini still hears the candidate's raw audio (no speech-to-text in between). LiveKit
      // only decides when they're done: Silero VAD finds speech, and LiveKit's multimodal turn
      // detector listens to how they speak (trailing "and…", pitch, rhythm) to tell a thinking
      // pause from the end of an answer.
      turnHandling: {
        turnDetection: new inference.TurnDetector(),
        // Quick when the answer is clearly over, up to TURN_PATIENCE_MS (default 3 s) of
        // patience mid-thought; adapts to the candidate's pace over the interview.
        endpointing: { mode: "dynamic", minDelay: 400, maxDelay: config.turnPatienceMs },
        // Backchannels ("mm-hm", "yeah") and short noises don't stop the interviewer. No
        // pause-and-resume on a suspected interruption: the Tavus avatar output doesn't handle
        // pausing, and its playback fell tens of seconds behind; a real interruption just stops.
        interruption: { mode: "adaptive", minDuration: 500, resumeFalseInterruption: false },
      },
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

    await session.start({
      agent: controller.firstAgent(),
      room: ctx.room,
      inputOptions: {
        // ai-coustics Voice Focus (LiveKit Cloud): keeps the dominant speaker and removes
        // background noise, other voices and leftover speaker echo before VAD, the turn
        // detector and Gemini hear it. This is what stops phantom "hello"/"thanks" turns.
        noiseCancellation: aiCoustics.audioEnhancement({ model: aiCoustics.EnhancerModel.QuailVfS }),
        // Pasted code arrives as chat text. The default handler always interrupts first; with
        // the Tavus avatar an interrupt with nothing playing waits 5 s for an acknowledgement
        // that never comes, so only interrupt when the interviewer is actually talking.
        textInputCallback: (sess, ev) => {
          if (sess.agentState === "speaking") sess.interrupt();
          sess.generateReply({ userInput: ev.text });
        },
      },
    });
    fixGeminiTurnSignals(session);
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
    controller.watchCandidate(participant);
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
