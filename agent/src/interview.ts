import {
  ATTRIBUTES,
  type CodeReviewUpdate,
  type CodingProblem,
  type DispatchMetadata,
  type InterviewStage,
  MAX_CODE_CHARS,
  STAGES,
  TOPICS,
} from "@jobnova/shared";
import { llm, voice } from "@livekit/agents";
import { type RemoteParticipant, type Room, TrackSource } from "@livekit/rtc-node";
import { z } from "zod";
import type { CodeReview, CodeReviewer } from "./code-review.ts";
import type { AvatarExpressions } from "./expressions.ts";
import { type AnswerTimeUp, FloorControl } from "./floor.ts";
import { fetchProblemStatement } from "./leetcode.ts";
import { pickProblem } from "./problems.ts";
import {
  ASK_TO_REPEAT_INSTRUCTIONS,
  AVATAR_DROPPED_INSTRUCTIONS,
  DONE_WITHOUT_SPEECH_NOTE,
  FAREWELL_INSTRUCTIONS,
  HANDOVER_RESULT,
  REVIEW_ACK_INSTRUCTIONS,
  REVIEW_FAILED_INSTRUCTIONS,
  type StageContext,
  answerTimeUpNote,
  bridgeInstructions,
  endInterviewResult,
  finishStageResult,
  greetingInstructions,
  languageName,
  milestoneNote,
  reviewResultInstructions,
  silenceInstructions,
  stageInstructions,
  timeUpNote,
  timeUpNowInstructions,
  turnTimeNote,
} from "./prompts.ts";
import { SilenceWatch } from "./silence-watch.ts";

type Logger = {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
};

type Entry = { mode: "start" } | { mode: "tool" } | { mode: "timer"; cutIn: boolean };

/** A reviewed Round 3 submission (kept for the final report). */
export type ReviewedSubmission = { code: string; review: CodeReview; at: number; reviewMs: number };

/** Fraction of a stage that must pass before the interviewer may end it early by itself. */
const MIN_STAGE_FRACTION: Record<InterviewStage, number> = {
  intro: 0.25,
  experience: 0.4,
  technical: 0.4,
  coding: 0.4,
  wrapup: 0,
};
/**
 * A stage may run this far past its budget so the current exchange can finish (the interviewer
 * finishes its sentence, the candidate their answer). It's taken from the next stage.
 */
const OVERTIME_SEC = 10;
/** No stage shrinks below this share of its planned length because of earlier overtime. */
const MIN_BUDGET_FRACTION = 0.6;
/** Answer time when the interviewer didn't pick one with handOver (null: no limit). */
const DEFAULT_ANSWER_SEC: Record<InterviewStage, number | null> = {
  intro: 60,
  experience: 120,
  technical: 90,
  coding: null,
  wrapup: 60,
};
/** At the hard deadline, how long to let the interviewer finish its sentence. */
const FINISH_SENTENCE_MS = 8000;
/** At the hard deadline, how long to wait for the candidate to reach a pause before cutting in. */
const PAUSE_GRACE_MS = 2000;
/** Wait at most this long for a pause before telling the candidate what the review found. */
const REVIEW_PAUSE_WAIT_MS = 30_000;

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
 * The interviewer drives the interview with three tools: handOver (gives the candidate the floor
 * and the time to answer), finishStage (moves on) and endInterview (ends it). Each answers right
 * away and the work happens around it, so the interviewer never waits on a tool. Who may speak is
 * handled by FloorControl.
 *
 * Time: every answer carries a private note with the seconds left, and the instructions get notes
 * at 50% and 80%. When the budget runs out the interviewer is told to wrap up; the stage may run up
 * to 10 s over (taken from the next stage) so the current exchange can finish. Only after that does
 * the timer move on by itself, letting the interviewer finish its sentence first.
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
  readonly #floor: FloorControl;

  #stage: InterviewStage = "intro";
  #stageStartedAt = 0;
  #transitioning = false;
  #ended = false;
  readonly #silence: SilenceWatch;
  #candidateParticipant: RemoteParticipant | null = null;
  /** True when the interviewer's last words were a question the candidate hasn't answered yet. */
  #awaitingAnswer = false;
  #lastAssistantAt = 0;
  #lastAssistantComplete = true;
  /** Interviewer lines (speech handles) created so far. */
  #linesCreated = 0;
  #farewellPending = false;
  #timers: NodeJS.Timeout[] = [];
  #summaries: Partial<Record<InterviewStage, string>> = {};
  #highlights: string[] = [];
  #problem?: CodingProblem;
  /** Seconds each stage actually gets: its planned length minus the previous stage's overtime. */
  #budgets: Partial<Record<InterviewStage, number>> = {};
  /** Overtime used by the previous stage, to take from the next one. */
  #debtSec = 0;
  /** The latest time note kept in the instructions (50%, 80%, time up). */
  #timeNote: string | undefined;
  readonly #reviewer: CodeReviewer;
  #reviewing = false;
  #submissions: ReviewedSubmission[] = [];
  #expressions: AvatarExpressions | null = null;

  constructor(opts: {
    session: voice.AgentSession;
    room: Room;
    candidate: DispatchMetadata;
    durations: Record<InterviewStage, number>;
    logger: Logger;
    onFinished: () => void;
    reviewer: CodeReviewer;
    floor: { echoTailMs: number; audioDir?: string };
    /** LeetCode slug to always use in Round 3 (demos and tests). */
    forcedProblem?: string;
  }) {
    this.#forcedProblem = opts.forcedProblem;
    this.#reviewer = opts.reviewer;
    this.#session = opts.session;
    this.#room = opts.room;
    this.#candidate = opts.candidate;
    this.#durations = opts.durations;
    this.#logger = opts.logger;
    this.#onFinished = opts.onFinished;
    // After #candidate: the tool descriptions name the interview language.
    this.#tools = this.#buildTools();
    this.#floor = new FloorControl({
      session: this.#session,
      room: this.#room,
      logger: this.#logger,
      echoTailMs: opts.floor.echoTailMs,
      audioDir: opts.floor.audioDir,
      defaultSeconds: () => DEFAULT_ANSWER_SEC[this.#stage],
      maxSeconds: () => (this.#stageStartedAt ? Math.max(5, Math.round(this.#secondsLeft() + OVERTIME_SEC)) : null),
      onAnswerTimeUp: (info) => void this.#onAnswerTimeUp(info),
      // The question was asked just now (in the turn that called handOver).
      lastLineWasQuestion: () => this.#awaitingAnswer && Date.now() - this.#lastAssistantAt < 4000,
      turnNote: (extra) => this.turnNote(extra),
      isBusy: () => this.#transitioning || this.#ended,
      askToRepeat: () => this.#session.generateReply({ instructions: ASK_TO_REPEAT_INSTRUCTIONS }),
    });
    this.#silence = new SilenceWatch({
      session: this.#session,
      logger: this.#logger,
      // While code is being reviewed the candidate is waiting for the interviewer, not stuck. While
      // their answer clock runs, the clock is what ends a silence: check-ins would only disturb them.
      isPaused: () =>
        this.#transitioning || this.#ended || this.#stageStartedAt === 0 || this.#reviewing || this.#floor.counting,
      getContext: () => ({ stage: this.#stage, afterQuestion: this.#awaitingAnswer, micMuted: this.#micMuted() }),
      onNudge: (nudge) => {
        // A check-in isn't a new question: the candidate's answer clock keeps running.
        this.#floor.keepWindow();
        this.#floor.yieldToInterviewer("check-in");
        this.#session.generateReply({ instructions: silenceInstructions(nudge) });
      },
    });

    this.#session.on(voice.AgentSessionEventTypes.SpeechCreated, () => {
      this.#linesCreated++;
    });
    this.#session.on(voice.AgentSessionEventTypes.ConversationItemAdded, ({ item }) => {
      if (item.type !== "message") return;
      const text = (item.textContent ?? "").trim();
      if (!text) return;
      if (item.role === "user") {
        this.#awaitingAnswer = false;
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

  /** Who may speak; main.ts connects it to the Gemini patch and the candidate's mic. */
  get floor(): FloorControl {
    return this.#floor;
  }

  firstAgent(): voice.Agent {
    return this.#buildAgent("intro", { mode: "start" });
  }

  /** The candidate, so check-ins can tell when their microphone is muted. */
  watchCandidate(participant: RemoteParticipant): void {
    this.#candidateParticipant = participant;
  }

  /** Facial expressions for the Tavus avatar (absent when running voice-only). */
  attachExpressions(expressions: AvatarExpressions): void {
    this.#expressions = expressions;
  }

  /** Reviewed Round 3 submissions, oldest first. */
  get submissions(): readonly ReviewedSubmission[] {
    return this.#submissions;
  }

  /** The candidate clicked "Done" (or pressed Space): their answer goes to the interviewer now. */
  async candidateDone(): Promise<string> {
    if (this.#ended) return "ended";
    return this.#floor.candidateDone((spoke) => (spoke ? undefined : DONE_WITHOUT_SPEECH_NOTE));
  }

  /**
   * The avatar left the call while the interviewer was talking, and its voice moved to the room:
   * the rest of that line went to the avatar that left. Stop it and have the interviewer say what
   * happened and repeat itself.
   */
  async avatarLeft(): Promise<void> {
    const candidateHasFloor = () => this.#floor.owner === "candidate";
    if (this.#ended || candidateHasFloor()) return;
    try {
      void this.#session.interrupt({ force: true }).await.catch(() => {});
    } catch {
      // a line that can't be interrupted: let it end
    }
    await this.#waitFor(() => this.#session.agentState !== "speaking" && !this.#transitioning, 8000);
    if (this.#ended || candidateHasFloor()) return;
    this.#logger.info({ stage: this.#stage }, "repeating the line the avatar didn't play");
    await this.#deliver(AVATAR_DROPPED_INSTRUCTIONS);
  }

  /** The candidate's browser heard them cut in over the interviewer ("wait, wait"). */
  candidateBargeIn(): string {
    if (this.#ended || this.#transitioning) return "ignored";
    const result = this.#floor.bargeIn();
    if (result === "ok") this.#logger.info({ stage: this.#stage }, "candidate barged in");
    return result;
  }

  /** The private note sent with each finished candidate turn: time left, plus `extra`. */
  turnNote(extra?: string): string | null {
    if (this.#ended || this.#transitioning || !this.#stageStartedAt) return extra ? `[note: ${extra}]` : null;
    return turnTimeNote(this.#stage, this.#secondsLeft(), extra);
  }

  dispose(): void {
    this.#ended = true;
    this.#clearTimers();
    this.#silence.dispose();
    this.#floor.dispose();
  }

  // ---- Code review ---------------------------------------------------------------------------

  /**
   * The candidate clicked "Submit for review" in Round 3. Gemini Live only watches the screen;
   * the exact code goes to the code reviewer (Gemini Flash with thinking) together with the
   * LeetCode statement. While it runs, the interviewer says it's reading the code. The result
   * goes into the interviewer's instructions as private notes right away, and the interviewer
   * talks about it at the candidate's next pause. The candidate's chat shows a short summary.
   */
  async submitCode(id: string, rawCode: string, from: string): Promise<void> {
    const send = (update: CodeReviewUpdate) => this.#sendReviewUpdate(update, from);
    const code = rawCode.replace(/\r\n/g, "\n").trim();
    const problem = this.#problem;
    if (this.#ended || this.#stage !== "coding" || this.#transitioning || !problem) {
      return send({ id, status: "rejected", reason: "Code review is only available during Round 3." });
    }
    if (this.#reviewing) return send({ id, status: "rejected", reason: "Your previous code is still being reviewed." });
    if (code.replace(/\s/g, "").length < 10) return send({ id, status: "rejected", reason: "That's too short to review." });
    if (code.length > MAX_CODE_CHARS) {
      return send({ id, status: "rejected", reason: `Keep it under ${MAX_CODE_CHARS} characters.` });
    }

    this.#reviewing = true;
    this.#silence.reset("code submitted");
    await send({ id, status: "reviewing" });
    this.#logger.info({ chars: code.length, submission: this.#submissions.length + 1 }, "code submitted for review");
    const ack = this.#acknowledgeSubmission();

    const started = Date.now();
    let review: CodeReview;
    try {
      const statement = await fetchProblemStatement(problem);
      const previous = this.#submissions.at(-1);
      review = await this.#reviewer.review({ problem, statement, code, previous });
    } catch (error) {
      this.#reviewing = false;
      this.#logger.warn({ error: error instanceof Error ? error.message : String(error) }, "code review failed");
      await send({ id, status: "failed" });
      await ack;
      if (this.#stillCoding() && (await this.#whenQuiet(REVIEW_PAUSE_WAIT_MS)) && this.#stillCoding()) {
        await this.#say(REVIEW_FAILED_INSTRUCTIONS);
      }
      this.#silence.reset("review failed");
      return;
    }

    const reviewMs = Date.now() - started;
    this.#submissions.push({ code, review, at: started, reviewMs });
    this.#reviewing = false;
    this.#logger.info(
      { verdict: review.verdict, issues: review.issues.length, time: review.timeComplexity, reviewMs },
      "code reviewed",
    );
    await send({
      id,
      status: "done",
      verdict: review.verdict,
      timeComplexity: review.timeComplexity,
      spaceComplexity: review.spaceComplexity,
      issueCount: review.issues.filter((i) => i.kind !== "style").length,
      // Saved in the browser for the final report; the chat only shows the summary above.
      review,
    });
    if (!this.#stillCoding()) return; // time ran out meanwhile: the notes are kept for the report

    // The notes go in right away, so even a reply that starts before the spoken verdict knows them.
    await this.#refreshInstructions();
    await ack;
    if (!(await this.#whenQuiet(REVIEW_PAUSE_WAIT_MS)) || !this.#stillCoding()) {
      this.#logger.info({}, "no pause to talk about the review; it stays in the notes");
      return;
    }
    this.#expressions?.show(review.verdict === "correct" ? "happiness" : "neutral", "code review");
    await this.#say(reviewResultInstructions(review));
    this.#silence.reset("review delivered");
  }

  /** "Got it, let me read through this." Only when nobody is talking. */
  async #acknowledgeSubmission(): Promise<void> {
    if (this.#session.userState === "speaking" || this.#session.agentState !== "listening") return;
    await this.#say(REVIEW_ACK_INSTRUCTIONS, true);
  }

  #stillCoding(): boolean {
    return this.#stage === "coding" && !this.#transitioning && !this.#ended;
  }

  /** Resolves true once nobody has spoken for a moment (the candidate paused, the interviewer is done). */
  #whenQuiet(timeoutMs: number): Promise<boolean> {
    const quiet = () => this.#session.userState !== "speaking" && this.#session.agentState === "listening";
    return new Promise((resolve) => {
      const started = Date.now();
      let quietSince = 0;
      const check = () => {
        if (this.#ended) return resolve(false);
        if (quiet()) {
          quietSince ||= Date.now();
          if (Date.now() - quietSince >= 700) return resolve(true);
        } else {
          quietSince = 0;
        }
        if (Date.now() - started >= timeoutMs) return resolve(false);
        setTimeout(check, 100);
      };
      check();
    });
  }

  async #sendReviewUpdate(update: CodeReviewUpdate, to: string): Promise<void> {
    try {
      await this.#room.localParticipant?.sendText(JSON.stringify(update), {
        topic: TOPICS.codeReview,
        destinationIdentities: [to],
      });
    } catch (error) {
      this.#logger.warn({ error: error instanceof Error ? error.message : String(error) }, "failed to send review update");
    }
  }

  #micMuted(): boolean {
    const p = this.#candidateParticipant;
    if (!p) return false;
    for (const pub of p.trackPublications.values()) {
      if (pub.source === TrackSource.SOURCE_MICROPHONE) return pub.muted === true;
    }
    return true; // no microphone track at all
  }

  // ---- Tools ---------------------------------------------------------------------------------

  #buildTools(): llm.ToolContextLike {
    const handOver = llm.tool({
      description:
        "Call as the last thing in every turn where you ask the candidate something, after the question. Lets them answer without being interrupted. answerSeconds is how long they get: about 30 for a short answer, 60 to 90 to explain a concept, 120 to 180 for a project story or a design, 0 for no limit (only when asking them to start coding). Say nothing after calling it.",
      parameters: z.object({
        answerSeconds: z.number().describe("Seconds the candidate has to answer, or 0 for no limit."),
      }),
      execute: async ({ answerSeconds }) => {
        const seconds = Math.round(answerSeconds);
        this.#floor.setNextAnswerWindow(seconds <= 0 ? null : Math.min(180, Math.max(15, seconds)));
        this.#logger.info({ answerSeconds: seconds }, "interviewer handed over");
        // No reply wanted: the candidate answers next. (Asking for one left LiveKit waiting for an
        // empty "reply" and the interviewer stuck in "thinking", with the candidate still muted.)
        return new llm.ToolResult(HANDOVER_RESULT, { replyRequired: false });
      },
    });

    const finishStage = llm.tool({
      description:
        "Move to the next part of the interview, as soon as this part's goal is met or a timing note says time is up. You'll say transitionLine right after the call; don't say it before.",
      parameters: z.object({
        transitionLine: z.string().describe(`The one short sentence you'll say as you move on, in ${languageName(this.#candidate)}.`),
        summary: z.string().describe("One sentence on what the candidate showed in this part."),
        highlights: z
          .array(z.string())
          .max(3)
          .describe("Up to three projects, companies or technologies the candidate mentioned that are worth following up.")
          .optional(),
      }),
      execute: async ({ transitionLine, summary, highlights }) => {
        // Gemini sometimes asks a question in the same turn as the call; its transcript lands a
        // moment after. Give it that moment so we know whether to wait for an answer first.
        const asked = await this.#spokeQuestionInThisTurn(400);
        return this.#onFinishStageTool(transitionLine, summary, highlights ?? [], asked);
      },
    });

    const endInterview = llm.tool({
      description:
        "The only way to end the interview. Call it in the wrap-up when the candidate has nothing more to ask, or at any point if the candidate asks to stop or clearly can't continue. You'll say goodbye right after the call; don't say it before.",
      parameters: z.object({
        reason: z
          .enum(["wrapup_complete", "candidate_asked_to_stop", "candidate_cannot_continue"])
          .describe("Why the interview is ending."),
        goodbye: z.string().describe(`Your short, warm goodbye, in ${languageName(this.#candidate)}.`),
      }),
      execute: async ({ reason, goodbye }) => {
        if (this.#ended) {
          // The timer ended the interview and asked for a goodbye; Gemini may answer that with
          // this tool call instead of speech. Let its reply to this call be the goodbye.
          if (this.#farewellPending) return endInterviewResult(goodbye);
          return "The interview is already over and you've said goodbye. Say nothing more.";
        }
        if (reason === "wrapup_complete" && this.#stage !== "wrapup") {
          return "You're not in the wrap-up yet. Continue the current part of the interview.";
        }
        this.#logger.info({ reason, stage: this.#stage }, "interviewer ended the interview");
        void this.#finish("tool");
        return endInterviewResult(goodbye);
      },
    });

    return { handOver, finishStage, endInterview };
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

  #onFinishStageTool(
    transitionLine: string,
    summary: string,
    highlights: string[],
    askedJustNow: boolean,
  ): string | ReturnType<typeof llm.handoff> {
    if (this.#ended) return "The interview is already over.";
    if (this.#transitioning) return "You're already moving on. Continue.";
    if (this.#stage === "wrapup") return "This is the wrap-up. When you're done, call endInterview instead.";
    if (this.#reviewing) {
      return "You're still reading the code they just submitted. Don't move on yet; you'll get your notes on it in a moment.";
    }
    const next = this.#nextStage();

    const elapsed = (Date.now() - this.#stageStartedAt) / 1000;
    const minimum = this.#budget(this.#stage) * MIN_STAGE_FRACTION[this.#stage];
    if (elapsed < minimum) {
      this.#logger.info({ stage: this.#stage, elapsed: Math.round(elapsed) }, "finishStage refused: too early");
      return "It's too early to move on. Stay in this part: react to the candidate's last answer and ask your next question.";
    }
    this.#transitioning = true;
    this.#recordStage(summary, highlights);
    this.#carryOvertime();
    this.#logger.info({ from: this.#stage, to: next, by: "interviewer", afterQuestion: askedJustNow }, "stage transition");
    return llm.handoff({
      agent: this.#buildAgent(next, { mode: "tool" }),
      // If the interviewer just asked something, let the candidate answer first: the next
      // stage's instructions are already active, so its first question follows that answer.
      returns: askedJustNow
        ? "Noted. You just asked the candidate a question, so produce no speech at all now (not even filler) and wait for their answer. Then react briefly and continue with the next part of the interview."
        : finishStageResult(next, transitionLine, this.#problem),
    });
  }

  // ---- Stages --------------------------------------------------------------------------------

  #buildAgent(stage: InterviewStage, entry: Entry): StageAgent {
    if (stage === "coding" && !this.#problem) {
      this.#problem = pickProblem(this.#candidate.seniority, this.#forcedProblem);
      // Warm the cache so the first review doesn't wait for LeetCode.
      void fetchProblemStatement(this.#problem);
    }
    // The stage's budget is decided now, so its instructions plan for the time it really gets.
    this.#budgets[stage] = Math.max(Math.round(this.#durations[stage] * MIN_BUDGET_FRACTION), this.#durations[stage] - this.#debtSec);
    this.#debtSec = 0;
    return new StageAgent(stage, stageInstructions(stage, this.#context(stage)), this.#tools, (agent) =>
      this.#enterStage(agent, entry),
    );
  }

  async #enterStage(agent: StageAgent, entry: Entry): Promise<void> {
    const stage = agent.stage;
    this.#stage = stage;
    this.#stageStartedAt = Date.now();
    this.#transitioning = false;
    this.#timeNote = undefined;
    this.#silence.reset("new stage");
    this.#scheduleDeadlines(stage);
    // For the UI; on a slow connection this took seconds, so the interviewer doesn't wait for it.
    void this.#publishStage(stage);
    this.#logger.info({ stage, budgetSec: this.#budget(stage), entry: entry.mode }, "stage started");

    if (entry.mode === "start") {
      if (this.#candidate.style !== "tough") this.#expressions?.show("happiness", "greeting");
      this.#session.generateReply({ instructions: greetingInstructions(this.#candidate) });
    } else if (entry.mode === "timer" && stage !== "intro") {
      void this.#deliver(bridgeInstructions(stage, entry.cutIn, this.#problem));
    }
    // entry.mode === "tool": Gemini already replies to the finishStage result with its transition.
  }

  /**
   * Makes the interviewer say `line` now, exactly once, without being interrupted: the candidate's
   * open turn (if they're mid-answer) is closed and their mic stays off toward the AI until the
   * line has played.
   */
  async #deliver(line: string): Promise<void> {
    this.#floor.takeForInterviewer();
    try {
      await this.#session.generateReply({ instructions: line, allowInterruptions: false }).waitForPlayout();
    } catch (error) {
      this.#logger.warn({ error: error instanceof Error ? error.message : String(error) }, "interviewer line failed");
    }
  }

  /** A line between the candidate's turns (review results, acknowledgements); `keep`: don't reset their answer clock. */
  async #say(line: string, keep = true): Promise<void> {
    if (keep) this.#floor.keepWindow();
    else this.#floor.expectLine();
    this.#floor.yieldToInterviewer("interviewer line");
    try {
      await this.#session.generateReply({ instructions: line }).waitForPlayout();
    } catch (error) {
      this.#logger.warn({ error: error instanceof Error ? error.message : String(error) }, "interviewer line failed");
    }
  }

  #scheduleDeadlines(stage: InterviewStage): void {
    this.#clearTimers();
    const budgetMs = this.#budget(stage) * 1000;
    const at = (fraction: number, run: () => void) => this.#timers.push(setTimeout(run, budgetMs * fraction));
    if (stage !== "wrapup") {
      if (budgetMs >= 60_000) at(0.5, () => void this.#onMilestone(stage, false));
      at(0.8, () => void this.#onMilestone(stage, true));
    }
    at(1, () => void this.#onTimeUp(stage));
    this.#timers.push(setTimeout(() => void this.#onHardDeadline(stage), budgetMs + OVERTIME_SEC * 1000));
  }

  async #onMilestone(stage: InterviewStage, late: boolean): Promise<void> {
    if (this.#stage !== stage || this.#transitioning || this.#ended) return;
    const secondsLeft = Math.round(this.#secondsLeft());
    this.#logger.info({ stage, secondsLeft }, late ? "80% of the stage: wrap up soon" : "half of the stage gone");
    this.#timeNote = milestoneNote(secondsLeft, late);
    await this.#refreshInstructions();
  }

  /** The budget is used up: the interviewer wraps up at the next chance (up to 10 s of overtime). */
  async #onTimeUp(stage: InterviewStage): Promise<void> {
    if (this.#stage !== stage || this.#transitioning || this.#ended) return;
    this.#logger.info({ stage }, "stage time is up");
    this.#timeNote = timeUpNote(stage);
    await this.#refreshInstructions();
    // Nobody is mid-sentence and the candidate hasn't started answering: move on now. Otherwise
    // the timing note sent with their answer tells the interviewer to wrap up.
    const quiet =
      this.#session.agentState === "listening" &&
      this.#session.userState !== "speaking" &&
      this.#floor.owner === "candidate" &&
      !this.#floor.candidateSpoke;
    if (quiet) void this.#say(timeUpNowInstructions(stage), false);
  }

  async #onHardDeadline(stage: InterviewStage): Promise<void> {
    if (this.#stage !== stage || this.#transitioning || this.#ended) return;
    if (stage === "wrapup") {
      await this.#finish("timer");
      return;
    }
    this.#transitioning = true;

    // Let the interviewer finish its sentence, then give the candidate a moment to pause.
    await this.#waitFor(() => this.#session.agentState !== "speaking", FINISH_SENTENCE_MS);
    if (this.#ended) return;
    if (this.#session.agentState === "speaking") await this.#stopInterviewer();
    const paused = await this.#waitFor(() => this.#session.userState !== "speaking", PAUSE_GRACE_MS);
    if (this.#ended) return;
    const cutIn = !paused;

    this.#recordStage(undefined, []);
    this.#carryOvertime();
    const next = this.#nextStage();
    this.#logger.info({ from: stage, to: next, by: "timer", cutIn }, "stage transition");
    this.#session.updateAgent(this.#buildAgent(next, { mode: "timer", cutIn }));
  }

  /**
   * The candidate's answer time (from handOver) ran out: like Done, their turn ends and Gemini
   * replies, told that time ran out (and whether they were still talking, or said nothing).
   */
  async #onAnswerTimeUp({ spoke, speakingNow }: AnswerTimeUp): Promise<void> {
    if (this.#transitioning || this.#ended || this.#floor.owner !== "candidate") return;
    // The round itself is over: its deadline takes care of moving on.
    if (this.#secondsLeft() <= 0) return;
    let stillTalking = false;
    if (speakingNow) {
      // Let them finish the sentence they're in.
      const paused = await this.#waitFor(() => this.#session.userState !== "speaking", 3000);
      if (this.#transitioning || this.#ended || this.#floor.owner !== "candidate") return;
      stillTalking = !paused;
    }
    this.#silence.reset("answer time up");
    this.#floor.endCandidateTurn("time up", answerTimeUpNote(this.#stage, spoke || speakingNow || this.#floor.candidateSpoke, stillTalking));
  }

  async #finish(by: "tool" | "timer"): Promise<void> {
    if (this.#ended) return;
    this.#ended = true;
    this.#clearTimers();
    this.#logger.info({ by }, "interview finishing");

    if (by === "timer") {
      // Let the interviewer finish its sentence before the goodbye.
      await this.#waitFor(() => this.#session.agentState !== "speaking", FINISH_SENTENCE_MS, true);
      await this.#stopInterviewer();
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
      // The line that called the tool may still be playing; the goodbye is the next one.
      this.#floor.takeForInterviewer();
      const linesBefore = this.#linesCreated;
      await this.#waitFor(() => this.#linesCreated > linesBefore, 6000, true);
      await this.#waitFor(() => this.#session.agentState === "speaking", 4000, true);
      await this.#waitFor(() => this.#session.agentState !== "speaking", 15000, true);
    }
    // Don't let any late reply play (or show in the transcript) after the goodbye.
    this.#floor.dispose();
    this.#session.output.setAudioEnabled(false);
    this.#session.output.setTranscriptionEnabled(false);
    this.#session.input.setAudioEnabled(false);
    await this.#publishStage("ended");
    await new Promise((r) => setTimeout(r, 1500));
    this.#onFinished();
  }

  // ---- Helpers -------------------------------------------------------------------------------

  #budget(stage: InterviewStage): number {
    return this.#budgets[stage] ?? this.#durations[stage];
  }

  #secondsLeft(): number {
    return this.#budget(this.#stage) - (Date.now() - this.#stageStartedAt) / 1000;
  }

  /** Overtime this stage used comes out of the next one. */
  #carryOvertime(): void {
    this.#debtSec = Math.min(OVERTIME_SEC, Math.max(0, Math.round(-this.#secondsLeft())));
  }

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
      durationSec: this.#budget(stage),
      highlights: this.#highlights,
      summaries: this.#summaries,
      problem: this.#problem,
      latestReview: this.#latestReview(),
    };
  }

  #latestReview(): StageContext["latestReview"] {
    const last = this.#submissions.at(-1);
    return last && { code: last.code, review: last.review, number: this.#submissions.length };
  }

  async #refreshInstructions(): Promise<void> {
    try {
      await this.#session.currentAgent.updateInstructions(
        stageInstructions(this.#stage, this.#context(this.#stage), this.#timeNote),
      );
    } catch (error) {
      this.#logger.warn({ error: error instanceof Error ? error.message : String(error) }, "failed to update instructions");
    }
  }

  async #publishStage(stage: InterviewStage | "ended"): Promise<void> {
    const attributes: Record<string, string> = {
      [ATTRIBUTES.stage]: stage,
      [ATTRIBUTES.stageDurationSec]: stage === "ended" ? "0" : String(this.#budget(stage)),
    };
    if (stage === "coding" && this.#problem) attributes[ATTRIBUTES.problem] = JSON.stringify(this.#problem);
    try {
      await this.#room.localParticipant?.setAttributes(attributes);
    } catch (error) {
      this.#logger.warn({ error: error instanceof Error ? error.message : String(error) }, "failed to publish stage");
    }
  }

  /**
   * Stops the interviewer mid-sentence. A line played with interruptions disabled makes
   * `interrupt()` throw (which once left a stage stuck past its deadline): let it finish instead.
   */
  async #stopInterviewer(): Promise<void> {
    if (this.#session.agentState !== "speaking") return;
    try {
      const done = this.#session.interrupt().await;
      await Promise.race([done, new Promise((r) => setTimeout(r, 5000))]);
    } catch {
      await this.#waitFor(() => this.#session.agentState !== "speaking", 10_000, true);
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
