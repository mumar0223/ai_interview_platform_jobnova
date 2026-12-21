import {
  ATTRIBUTES,
  type CodingProblem,
  type DispatchMetadata,
  type InterviewStage,
  STAGES,
} from "@jobnova/shared";
import { llm, voice } from "@livekit/agents";
import { type RemoteParticipant, type Room, TrackSource } from "@livekit/rtc-node";
import { z } from "zod";
import { pickProblem } from "./problems.ts";
import {
  FAREWELL_INSTRUCTIONS,
  type StageContext,
  bridgeInstructions,
  greetingInstructions,
  silenceInstructions,
  softDeadlineNote,
  stageInstructions,
} from "./prompts.ts";
import { SilenceWatch } from "./silence-watch.ts";

type Logger = {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
};

type Entry = { mode: "start" } | { mode: "tool" } | { mode: "timer"; cutIn: boolean };

/** Fraction of a stage that must pass before the interviewer may end it early by itself. */
const MIN_STAGE_FRACTION: Record<InterviewStage, number> = {
  intro: 0.25,
  experience: 0.4,
  technical: 0.4,
  coding: 0.4,
  wrapup: 0,
};
/** The interviewer is told to start wrapping up at this fraction of the stage. */
const SOFT_DEADLINE_FRACTION = 0.8;
/** At the hard deadline, wait this long for a natural pause before cutting in. */
const PAUSE_GRACE_MS = 3000;

/** One agent per stage (LiveKit multi-agent). All share the same tool objects, so a handoff only
 *  changes instructions and Gemini Live keeps the same session (no reconnect, no audio gap). */
class StageAgent extends voice.Agent {
  readonly stage: InterviewStage;
  readonly #onEnter: (agent: StageAgent) => Promise<void>;

  constructor(stage: InterviewStage, instructions: string, tools: llm.ToolContextLike, onEnter: (agent: StageAgent) => Promise<void>) {
    super({ id: `stage_${stage}`, instructions, tools });
    this.stage = stage;
    this.#onEnter = onEnter;
  }

  override async onEnter(): Promise<void> {
    await this.#onEnter(this);
  }
}

/**
 * Runs the interview: intro, three rounds and a wrap-up, each with a time budget.
 *
 * A stage ends in one of two ways, and a lock makes sure only one of them wins:
 * - the interviewer calls `finishStage` (after a minimum time), which hands off to the next agent;
 * - the stage's hard deadline passes. The controller waits up to 3 s for a pause, then cuts in,
 *   even if the candidate is still talking (their audio is paused for the short transition line
 *   so the interviewer can't be talked over).
 * At 80% of each stage the interviewer is quietly told to wrap up after the current answer.
 * A silence watch makes the interviewer check in when nobody has spoken for a while.
 *
 * "The candidate is talking" is LiveKit's user state, driven by Silero VAD on noise-cleaned
 * audio; turns end when LiveKit's turn detector says so (see main.ts).
 */
export class InterviewController {
  readonly #session: voice.AgentSession;
  readonly #room: Room;
  readonly #candidate: DispatchMetadata;
  readonly #durations: Record<InterviewStage, number>;
  readonly #logger: Logger;
  readonly #onFinished: () => void;
  readonly #tools: llm.ToolContextLike;
  readonly #forcedProblem: string | undefined;

  #stage: InterviewStage = "intro";
  #stageStartedAt = 0;
  #transitioning = false;
  #ended = false;
  readonly #silence: SilenceWatch;
  #candidate_participant: RemoteParticipant | null = null;
  /** True when the interviewer's last words were a question the candidate hasn't answered yet. */
  #awaitingAnswer = false;
  #lastAssistantAt = 0;
  #lastAssistantComplete = true;
  #farewellPending = false;
  #timers: NodeJS.Timeout[] = [];
  #summaries: Partial<Record<InterviewStage, string>> = {};
  #highlights: string[] = [];
  #problem?: CodingProblem;

  constructor(opts: {
    session: voice.AgentSession;
    room: Room;
    candidate: DispatchMetadata;
    durations: Record<InterviewStage, number>;
    logger: Logger;
    onFinished: () => void;
    /** LeetCode slug to always use in Round 3 (demos and tests). */
    forcedProblem?: string;
  }) {
    this.#forcedProblem = opts.forcedProblem;
    this.#session = opts.session;
    this.#room = opts.room;
    this.#candidate = opts.candidate;
    this.#durations = opts.durations;
    this.#logger = opts.logger;
    this.#onFinished = opts.onFinished;
    this.#tools = this.#buildTools();
    this.#silence = new SilenceWatch({
      session: this.#session,
      logger: this.#logger,
      isPaused: () => this.#transitioning || this.#ended || this.#stageStartedAt === 0,
      getContext: () => ({ stage: this.#stage, afterQuestion: this.#awaitingAnswer, micMuted: this.#micMuted() }),
      onNudge: (nudge) => {
        this.#session.generateReply({ instructions: silenceInstructions(nudge) });
      },
    });

    this.#session.on(voice.AgentSessionEventTypes.ConversationItemAdded, ({ item }) => {
      if (item.type !== "message") return;
      const text = (item.textContent ?? "").trim();
      if (!text) return;
      if (item.role === "user") {
        this.#awaitingAnswer = false;
        // Pasted code (typed chat) counts as the candidate doing something.
        this.#silence.reset("candidate message");
      } else if (item.role === "assistant") {
        this.#awaitingAnswer = text.endsWith("?");
        this.#lastAssistantAt = Date.now();
        this.#lastAssistantComplete = !item.interrupted;
      }
    });
  }

  get stage(): InterviewStage {
    return this.#stage;
  }

  firstAgent(): voice.Agent {
    return this.#buildAgent("intro", { mode: "start" });
  }

  /** The candidate, so check-ins can tell when their microphone is muted. */
  watchCandidate(participant: RemoteParticipant): void {
    this.#candidate_participant = participant;
  }

  dispose(): void {
    this.#ended = true;
    this.#clearTimers();
    this.#silence.dispose();
  }

  #micMuted(): boolean {
    const p = this.#candidate_participant;
    if (!p) return false;
    for (const pub of p.trackPublications.values()) {
      if (pub.source === TrackSource.SOURCE_MICROPHONE) return pub.muted === true;
    }
    return true; // no microphone track at all
  }

  // ---- Tools -------------------------------------------------------------------------------

  #buildTools(): llm.ToolContextLike {
    const finishStage = llm.tool({
      description:
        "Call when the current part of the interview is complete and it's time to move to the next one. Don't announce the move before calling; you'll get instructions for the next part.",
      parameters: z.object({
        summary: z.string().describe("One sentence on what the candidate showed in this part."),
        highlights: z
          .array(z.string())
          .max(3)
          .describe("Up to three projects, companies or technologies the candidate mentioned that are worth following up.")
          .optional(),
      }),
      execute: async ({ summary, highlights }) => {
        // Gemini sometimes speaks a line in the same turn as the tool call; its transcript lands
        // a moment after the call. Give it that moment so we know whether it just asked a question.
        const asked = await this.#spokeQuestionInThisTurn(700);
        return this.#onFinishStageTool(summary, highlights ?? [], asked);
      },
    });

    const endInterview = llm.tool({
      description:
        "Call when the interview is over: after the wrap-up, or if the candidate says they have to leave. You'll then say goodbye.",
      parameters: z.object({ reason: z.string().describe("Why the interview is ending.") }),
      execute: async ({ reason }) => {
        if (this.#ended) {
          // The timer ended the interview and asked for a goodbye; Gemini may answer that with
          // this tool call instead of speech. Let its reply to this call be the goodbye.
          if (this.#farewellPending) return FAREWELL_INSTRUCTIONS;
          return "The interview is already over and you've said goodbye. Say nothing more.";
        }
        if (this.#stage !== "wrapup" && !/\b(leave|leaving|stop|quit|end|bye|emergency)\b/i.test(reason)) {
          return "Only end the interview during the wrap-up, or if the candidate asks to leave. Continue the current part.";
        }
        void this.#finish("tool");
        return "Now say a brief, warm goodbye in one or two sentences: thank them for their time and wish them luck. Don't ask anything else.";
      },
    });

    return { finishStage, endInterview };
  }

  #spokeQuestionInThisTurn(waitMs: number): Promise<boolean> {
    const since = Date.now();
    return new Promise((resolve) => {
      const check = () => {
        if (this.#lastAssistantAt >= since - 300) return resolve(this.#awaitingAnswer);
        if (Date.now() - since >= waitMs) return resolve(false);
        setTimeout(check, 50);
      };
      check();
    });
  }

  #onFinishStageTool(summary: string, highlights: string[], askedJustNow: boolean): string | ReturnType<typeof llm.handoff> {
    if (this.#ended) return "The interview is already over.";
    if (this.#transitioning) return "You're already moving on. Continue.";
    if (this.#stage === "wrapup") return "This is the wrap-up. When you're done, call endInterview instead.";
    const next = this.#nextStage();

    const elapsed = (Date.now() - this.#stageStartedAt) / 1000;
    const minimum = this.#durations[this.#stage] * MIN_STAGE_FRACTION[this.#stage];
    if (elapsed < minimum) {
      this.#logger.info({ stage: this.#stage, elapsed: Math.round(elapsed) }, "finishStage refused: too early");
      return "It's too early to move on. Stay in this part: react to the candidate's last answer and ask your next question.";
    }
    this.#transitioning = true;
    this.#recordStage(summary, highlights);
    this.#logger.info({ from: this.#stage, to: next, by: "interviewer", afterQuestion: askedJustNow }, "stage transition");
    return llm.handoff({
      agent: this.#buildAgent(next, { mode: "tool" }),
      // If the interviewer just asked something, let the candidate answer first: the next
      // stage's instructions are already active, so its first question follows that answer.
      returns: askedJustNow
        ? "Noted. You just asked the candidate a question, so produce no speech at all now (not even filler) and wait for their answer. Then react briefly and continue with the next part of the interview."
        : `Moving on. ${bridgeInstructions(next, false)}`,
    });
  }

  // ---- Stages --------------------------------------------------------------------------------

  #buildAgent(stage: InterviewStage, entry: Entry): StageAgent {
    if (stage === "coding" && !this.#problem) this.#problem = pickProblem(this.#candidate.seniority, this.#forcedProblem);
    return new StageAgent(stage, stageInstructions(stage, this.#context(stage)), this.#tools, (agent) =>
      this.#enterStage(agent, entry),
    );
  }

  async #enterStage(agent: StageAgent, entry: Entry): Promise<void> {
    const stage = agent.stage;
    this.#stage = stage;
    this.#stageStartedAt = Date.now();
    this.#transitioning = false;
    this.#silence.reset("new stage");
    this.#scheduleDeadlines(stage);
    await this.#publishStage(stage);
    this.#logger.info({ stage, durationSec: this.#durations[stage], entry: entry.mode }, "stage started");

    if (entry.mode === "start") {
      this.#session.generateReply({ instructions: greetingInstructions(this.#candidate) });
    } else if (entry.mode === "timer" && stage !== "intro") {
      void this.#deliver(bridgeInstructions(stage, entry.cutIn));
    }
    // entry.mode === "tool": Gemini already replies to the finishStage result with the bridge line.
  }

  /**
   * Makes the interviewer say `line` now, exactly once.
   *
   * LiveKit owns turn-taking, so generateReply closes the candidate's open turn in Gemini and
   * asks for the line. If the candidate is still talking, their audio is detached while the line
   * plays: otherwise their speech would start a new turn and stop the interviewer mid-sentence.
   */
  async #deliver(line: string): Promise<void> {
    const cutIn = this.#session.userState === "speaking";
    if (cutIn) {
      this.#session.clearUserTurn();
      this.#session.input.setAudioEnabled(false);
    }
    try {
      await this.#session.generateReply({ instructions: line, allowInterruptions: !cutIn }).waitForPlayout();
    } catch (error) {
      this.#logger.warn({ error: error instanceof Error ? error.message : String(error) }, "interviewer line failed");
    } finally {
      if (cutIn) this.#session.input.setAudioEnabled(true);
    }
  }

  #scheduleDeadlines(stage: InterviewStage): void {
    this.#clearTimers();
    const total = this.#durations[stage] * 1000;
    if (stage !== "wrapup") {
      this.#timers.push(setTimeout(() => void this.#onSoftDeadline(stage), total * SOFT_DEADLINE_FRACTION));
    }
    this.#timers.push(setTimeout(() => void this.#onHardDeadline(stage), total));
  }

  async #onSoftDeadline(stage: InterviewStage): Promise<void> {
    if (this.#stage !== stage || this.#transitioning || this.#ended) return;
    const secondsLeft = Math.round(this.#durations[stage] * (1 - SOFT_DEADLINE_FRACTION));
    this.#logger.info({ stage, secondsLeft }, "soft deadline: asking interviewer to wrap up");
    const agent = this.#session.currentAgent;
    await agent.updateInstructions(stageInstructions(stage, this.#context(stage), softDeadlineNote(secondsLeft)));
  }

  async #onHardDeadline(stage: InterviewStage): Promise<void> {
    if (this.#stage !== stage || this.#transitioning || this.#ended) return;
    if (stage === "wrapup") {
      await this.#finish("timer");
      return;
    }
    this.#transitioning = true;

    // Give the candidate (or the interviewer) a moment to reach a natural pause.
    const paused = await this.#waitFor(
      () => this.#session.userState !== "speaking" && this.#session.agentState !== "speaking",
      PAUSE_GRACE_MS,
    );
    if (this.#ended) return;
    const cutIn = !paused && this.#session.userState === "speaking";
    if (this.#session.agentState === "speaking") this.#session.interrupt();

    this.#recordStage(undefined, []);
    const next = this.#nextStage();
    this.#logger.info({ from: stage, to: next, by: "timer", cutIn }, "stage transition");
    this.#session.updateAgent(this.#buildAgent(next, { mode: "timer", cutIn }));
  }

  async #finish(by: "tool" | "timer"): Promise<void> {
    if (this.#ended) return;
    this.#ended = true;
    this.#clearTimers();
    this.#logger.info({ by }, "interview finishing");

    if (by === "timer") {
      if (this.#session.agentState === "speaking") this.#session.interrupt();
      const before = this.#lastAssistantAt;
      this.#farewellPending = true;
      await this.#deliver(FAREWELL_INSTRUCTIONS);
      if (this.#lastAssistantAt <= before) {
        // Gemini answered with an endInterview call; its reply to that call is the goodbye.
        await this.#waitFor(() => this.#session.agentState === "speaking", 6000, true);
        await this.#waitFor(() => this.#session.agentState !== "speaking", 15000, true);
      }
      if (this.#lastAssistantAt <= before || !this.#lastAssistantComplete) {
        // The goodbye never came, or was cut off: ask once more.
        this.#logger.info({}, "goodbye missing or cut off; asking again");
        await this.#deliver(FAREWELL_INSTRUCTIONS);
      }
      this.#farewellPending = false;
    } else {
      // The goodbye is Gemini's reply to the endInterview result: wait for it to start and finish.
      await this.#waitFor(() => this.#session.agentState === "speaking", 6000, true);
      await this.#waitFor(() => this.#session.agentState !== "speaking", 15000, true);
    }
    // Don't let any late reply play (or show in the transcript) after the goodbye.
    this.#session.output.setAudioEnabled(false);
    this.#session.output.setTranscriptionEnabled(false);
    await this.#publishStage("ended");
    await new Promise((r) => setTimeout(r, 1500));
    this.#onFinished();
  }

  // ---- Helpers -------------------------------------------------------------------------------

  #nextStage(): Exclude<InterviewStage, "intro"> {
    const i = STAGES.indexOf(this.#stage);
    return STAGES[Math.min(i + 1, STAGES.length - 1)] as Exclude<InterviewStage, "intro">;
  }

  #recordStage(summary: string | undefined, highlights: string[]): void {
    if (summary) this.#summaries[this.#stage] = summary;
    for (const h of highlights) if (!this.#highlights.includes(h)) this.#highlights.push(h);
    this.#highlights = this.#highlights.slice(-6);
  }

  #context(stage: InterviewStage): StageContext {
    return {
      candidate: this.#candidate,
      durationSec: this.#durations[stage],
      highlights: this.#highlights,
      summaries: this.#summaries,
      problem: this.#problem,
    };
  }

  async #publishStage(stage: InterviewStage | "ended"): Promise<void> {
    const attributes: Record<string, string> = {
      [ATTRIBUTES.stage]: stage,
      [ATTRIBUTES.stageDurationSec]: stage === "ended" ? "0" : String(this.#durations[stage]),
    };
    if (stage === "coding" && this.#problem) attributes[ATTRIBUTES.problem] = JSON.stringify(this.#problem);
    try {
      await this.#room.localParticipant?.setAttributes(attributes);
    } catch (error) {
      this.#logger.warn({ error: error instanceof Error ? error.message : String(error) }, "failed to publish stage");
    }
  }

  #waitFor(condition: () => boolean, timeoutMs: number, evenIfEnded = false): Promise<boolean> {
    return new Promise((resolve) => {
      const started = Date.now();
      const check = () => {
        if (condition()) return resolve(true);
        if (Date.now() - started >= timeoutMs || (this.#ended && !evenIfEnded)) return resolve(false);
        setTimeout(check, 100);
      };
      check();
    });
  }

  #clearTimers(): void {
    for (const t of this.#timers) clearTimeout(t);
    this.#timers = [];
  }
}
