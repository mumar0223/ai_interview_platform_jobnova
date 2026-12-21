import {
  AGENT_NAME,
  ATTRIBUTES,
  DispatchMetadataSchema,
  INTERVIEW_LANGUAGES,
  MAX_CODE_CHARS,
  MAX_SESSION_SEC,
  MIC_AUDIO,
  RPC_BARGE_IN,
  RPC_DONE,
  STAGE_DURATIONS,
  SUBMISSION_ID_ATTRIBUTE,
  TOPICS,
  decodeMicPacket,
} from "@jobnova/shared";
import { type JobContext, ServerOptions, cli, defineAgent, log, voice } from "@livekit/agents";
import * as google from "@livekit/agents-plugin-google";
import { Behavior } from "@google/genai";
import { type RemoteParticipant, RoomEvent } from "@livekit/rtc-node";
import { fileURLToPath } from "node:url";
import { continueWithoutAvatar, startAvatar } from "./avatar.ts";
import { CodeReviewer } from "./code-review.ts";
import { config } from "./config.ts";
import { AvatarExpressions } from "./expressions.ts";
import { connectGeminiTurns } from "./gemini-turns.ts";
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
        // No proactivity: Gemini's "stay silent" mode answered finished turns with a literal
        // "<no speech>" instead of speaking.
        // Audio+video sessions are capped at 2 minutes without compression.
        contextWindowCompression: { slidingWindow: {} },
        // Gemini's own turn detection only counts silence, so a thinking pause ended the
        // candidate's turn. The call decides turns instead and tells Gemini when one starts and
        // ends (gemini-turns.ts), like the reference app's hold-to-talk.
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      }),
      // Turn-based: the candidate's turn ends only with Done (or Space) or when their answer time
      // runs out (floor.ts), never because LiveKit thinks they've finished. LiveKit's voice
      // detector still runs on the call's audio, only to know whether they're speaking.
      turnHandling: { turnDetection: "manual" },
    });
    attachSessionLogging(session, logger);

    // End the job when the session ends (candidate left, error, or the hard cap below).
    let closing = false;
    const shutdown = (reason: string) => {
      closing = true;
      ctx.shutdown(reason);
    };
    session.on(voice.AgentSessionEventTypes.Close, (ev) => {
      logger.info({ reason: ev.reason }, "session closed");
      shutdown("session closed");
    });
    const maxSession = setTimeout(() => {
      logger.warn({ maxSessionSec: MAX_SESSION_SEC }, "max session length reached");
      shutdown("max session length");
    }, MAX_SESSION_SEC * 1000);

    await ctx.connect();
    const started = await startAvatar(session, ctx.room, config.tavus, logger, ctx, config.livekit.url);
    const { avatar, status: avatarStatus } = started;
    // The call shows a toast when the avatar is unavailable, with the reason.
    void ctx.room.localParticipant?.setAttributes({ [ATTRIBUTES.avatar]: avatarStatus }).catch(() => {});

    const controller = new InterviewController({
      session,
      room: ctx.room,
      candidate,
      durations: STAGE_DURATIONS[pace],
      logger,
      onFinished: () => shutdown("interview finished"),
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

    // The avatar leaves mid-call (Tavus minutes ran out, a crash): carry on with voice only.
    const { output: avatarOutput, identity: avatarIdentity } = started;
    if (avatarOutput && avatarIdentity) {
      const onAvatarLeft = (p: RemoteParticipant) => {
        if (p.identity !== avatarIdentity) return;
        ctx.room.off(RoomEvent.ParticipantDisconnected, onAvatarLeft);
        if (closing) return;
        const reason = "The avatar left the call";
        logger.warn({ identity: avatarIdentity }, "avatar left; continuing voice-only");
        expressions?.dispose();
        const midLine = session.agentState === "speaking";
        const roomOutput = continueWithoutAvatar(ctx.room, avatarOutput, logger);
        ctx.addShutdownCallback(() => roomOutput.close());
        void ctx.room.localParticipant?.setAttributes({ [ATTRIBUTES.avatar]: reason }).catch(() => {});
        if (midLine) void controller.avatarLeft();
      };
      ctx.room.on(RoomEvent.ParticipantDisconnected, onAvatarLeft);
    }

    // Camera and screen frames go to Gemini during the candidate's turn only, with their audio.
    const vision = new CandidateVision(session, ctx.room, logger, () => controller.floor.owner === "candidate");
    ctx.addShutdownCallback(async () => {
      closing = true;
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
        // No noise filter: Gemini gets the browser's own mic audio as it is (see MIC_AUDIO), and
        // noise can't end or interrupt a turn any more.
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
          // A typed message ends the candidate's turn like Done; the reply answers it.
          controller.floor.yieldToInterviewer("typed message");
          sess.generateReply({ userInput: ev.text });
        },
      },
    });
    // The interviewer speaks first; nothing from the candidate reaches the AI until it's done.
    controller.floor.start();
    const gemini = connectGeminiTurns(
      session,
      () => controller.floor.isFillerNow(),
      () => controller.floor.silentTurn,
    );
    if (gemini) controller.floor.connectGemini(gemini);
    else logger.error({}, "couldn't connect to the Gemini session; the candidate won't be heard");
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

    // The candidate's mic for Gemini: raw 16 kHz pieces their browser records during their turn.
    ctx.room.on(RoomEvent.DataReceived, (payload, from, _kind, topic) => {
      if (topic !== MIC_AUDIO.topic || from?.identity !== participant.identity) return;
      const packet = decodeMicPacket(payload);
      if (packet) controller.floor.candidateAudio(packet);
    });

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
