import {
  AGENT_NAME,
  ATTRIBUTES,
  DispatchMetadataSchema,
  INTERVIEW_LANGUAGES,
  MAX_CODE_CHARS,
  MAX_SESSION_SEC,
  RPC_BARGE_IN,
  RPC_DONE,
  STAGE_DURATIONS,
  SUBMISSION_ID_ATTRIBUTE,
  TOPICS,
} from "@jobnova/shared";
import { type JobContext, ServerOptions, cli, defineAgent, inference, log, voice } from "@livekit/agents";
import * as google from "@livekit/agents-plugin-google";
import * as aiCoustics from "@livekit/plugins-ai-coustics";
import { Behavior } from "@google/genai";
import { fileURLToPath } from "node:url";
import { startAvatar } from "./avatar.ts";
import { CodeReviewer } from "./code-review.ts";
import { config } from "./config.ts";
import { AvatarExpressions } from "./expressions.ts";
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
        // Helps Gemini's recognition and voice; the prompt is what makes it speak only that language.
        language: INTERVIEW_LANGUAGES[candidate.language ?? "en"].code,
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
        // Quick when the answer is clearly over, up to TURN_PATIENCE_MS (default 4 s) of
        // patience mid-thought; adapts to the candidate's pace over the interview. The candidate
        // can always end an answer right away with "Done".
        endpointing: { mode: "dynamic", minDelay: 400, maxDelay: config.turnPatienceMs },
        // The candidate's audio is off toward the AI while it talks (see floor.ts), so these only
        // matter in the moment right after a barge-in. No pause-and-resume: the Tavus avatar
        // output doesn't handle pausing, and its playback fell tens of seconds behind.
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
    const { avatar, status: avatarStatus } = await startAvatar(session, ctx.room, config.tavus, logger);
    // The call shows a note when the avatar is unavailable, with the reason.
    void ctx.room.localParticipant?.setAttributes({ [ATTRIBUTES.avatar]: avatarStatus }).catch(() => {});

    const controller = new InterviewController({
      session,
      room: ctx.room,
      candidate,
      durations: STAGE_DURATIONS[pace],
      logger,
      onFinished: () => ctx.shutdown("interview finished"),
      reviewer: new CodeReviewer(config.google.project, config.review),
      floor: config.floor,
      forcedProblem: config.codingProblem,
    });
    const expressions = avatar
      ? new AvatarExpressions({
          avatar,
          session,
          project: config.google.project,
          config: config.emotion,
          style: candidate.style ?? "neutral",
          logger,
          getStage: () => controller.stage,
        })
      : null;
    if (expressions) controller.attachExpressions(expressions);
    const vision = new CandidateVision(session, ctx.room, logger);
    ctx.addShutdownCallback(async () => {
      clearTimeout(maxSession);
      controller.dispose();
      expressions?.dispose();
      ctx.room.unregisterTextStreamHandler(TOPICS.codeSubmission);
      ctx.room.localParticipant?.unregisterRpcMethod(RPC_DONE);
      ctx.room.localParticipant?.unregisterRpcMethod(RPC_BARGE_IN);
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
        // Typed chat on lk.chat (the UI sends code on its own topic, below). The default handler
        // always interrupts first; with the Tavus avatar an interrupt with nothing playing waits
        // 5 s for an acknowledgement that never comes, so only interrupt while the interviewer
        // is talking (and never a line that can't be interrupted).
        textInputCallback: (sess, ev) => {
          try {
            if (sess.agentState === "speaking") sess.interrupt();
          } catch {
            // the current line can't be interrupted; the reply queues behind it
          }
          sess.generateReply({ userInput: ev.text });
        },
      },
    });
    // The interviewer speaks first; the candidate's audio stays off toward the AI until it's done.
    controller.floor.start();
    const geminiHooks = fixGeminiTurnSignals(
      session,
      () => controller.turnNote(),
      () => controller.floor.isFillerNow(),
    );
    if (geminiHooks) controller.floor.connectGemini(geminiHooks);
    else logger.warn({}, "couldn't patch the Gemini session; turn signals and timing notes are off");
    logger.info(
      {
        room: ctx.room.name,
        model: config.google.model,
        location: config.google.location,
        avatar: avatar ? "tavus" : avatarStatus,
        pace,
        language: candidate.language ?? "en",
        role: candidate.normalizedRole ?? candidate.targetRole,
      },
      "interview started",
    );

    const participant = await ctx.waitForParticipant();
    controller.watchCandidate(participant);
    vision.start(participant.identity);

    // "Done" button / Space in the candidate's browser: they've finished their answer.
    ctx.room.localParticipant?.registerRpcMethod(RPC_DONE, async (data) => {
      if (data.callerIdentity !== participant.identity) return "ignored";
      return controller.candidateDone();
    });
    // The candidate's browser compares their mic with the interviewer's audio (it has both on one
    // clock, and the echo-cancelled mic) and calls this when they clearly cut in.
    ctx.room.localParticipant?.registerRpcMethod(RPC_BARGE_IN, async (data) => {
      if (data.callerIdentity !== participant.identity) return "ignored";
      return controller.candidateBargeIn();
    });

    // "Submit for review" in Round 3: the code goes to the reviewer, not into Gemini Live's chat.
    ctx.room.registerTextStreamHandler(TOPICS.codeSubmission, (reader, { identity }) => {
      void (async () => {
        if (identity !== participant.identity || (reader.info.totalSize ?? 0) > MAX_CODE_CHARS * 4) {
          await reader.close();
          return;
        }
        const id = reader.info.attributes?.[SUBMISSION_ID_ATTRIBUTE] ?? reader.info.streamId;
        const code = await reader.readAll();
        await controller.submitCode(id.slice(0, 64), code.slice(0, MAX_CODE_CHARS + 1), identity);
      })().catch((error: unknown) => {
        logger.warn({ error: error instanceof Error ? error.message : String(error) }, "code submission failed");
      });
    });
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
