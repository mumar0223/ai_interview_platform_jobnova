import { ATTRIBUTES, MIC_AUDIO, MIC_FINAL, type TurnState } from "@jobnova/shared";
import { voice } from "@livekit/agents";
import type { Room } from "@livekit/rtc-node";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GeminiTurns } from "./gemini-turns.ts";

type Logger = { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };

const RATE = MIC_AUDIO.sampleRate;
/** If the interviewer "thinks" this long after its turn without speaking, give the floor back. */
const STUCK_THINKING_MS = 10_000;
/** Speech this soon after handOver, before the candidate answers, is filler (see below). */
const FILLER_WINDOW_MS = 5000;
/** After the candidate's turn, the interviewer should be speaking within this long. */
const REPLY_TIMEOUT_MS = 8000;
/** A reply that ended without a sound is given this long for another to start (tools, a second part). */
const SILENT_REPLY_GRACE_MS = 1500;
/** "Done" waits at most this long for the browser's last piece of audio. */
const LAST_PIECE_WAIT_MS = 300;
/** A turn's audio is kept for the dev recording up to this length. */
const MAX_RECORDED_SEC = 600;
/** Interviewer audio this soon after a cut-in is the rest of the reply that was cut off. */
const LATE_AUDIO_AFTER_BARGE_IN_MS = 5000;
/** A turn whose loudest sample stays under -60 dBFS had no sound in it at all. */
const SILENT_PEAK = 33;

export type AnswerTimeUp = { spoke: boolean; speakingNow: boolean };

type TurnAudio = { packets: number; samples: number; sumSquares: number; peak: number; last: boolean; recording: Int16Array[] | null };
const emptyTurnAudio = (record: boolean): TurnAudio => ({ packets: 0, samples: 0, sumSquares: 0, peak: 0, last: false, recording: record ? [] : null });

/**
 * Who has the floor.
 *
 * - The interviewer's turn: nothing from the candidate's mic reaches Gemini, so echo from their
 *   speakers, fans or keyboards can't stop the interviewer or become an answer. The candidate's
 *   browser compares their mic with what the interviewer is playing and calls `bargeIn` only for a
 *   clear spike above the expected echo, like "wait, wait".
 * - The candidate's turn: opens when the interviewer stops (after a short echo tail). Gemini hears
 *   everything from then on: the browser sends its raw mic audio, the agent passes it on. Only two
 *   things end the turn, and the AI can't talk until one does: the candidate clicks Done (or
 *   presses Space), or the answer time the interviewer gave them runs out.
 * - After the turn, the interviewer must answer out loud. A reply that never comes, or comes as
 *   text only (Gemini sometimes writes "<!-- No speech -->" instead of speaking), makes the
 *   interviewer ask the candidate to repeat; if that fails too, the floor goes back to them.
 */
export class FloorControl {
  readonly #session: voice.AgentSession;
  readonly #room: Room;
  readonly #logger: Logger;
  readonly #echoTailMs: number;
  readonly #audioDir: string | undefined;
  readonly #defaultSeconds: () => number | null;
  readonly #maxSeconds: () => number | null;
  readonly #onAnswerTimeUp: (info: AnswerTimeUp) => void;
  readonly #lastLineWasQuestion: () => boolean;
  readonly #turnNote: (extra?: string) => string | null;
  readonly #isBusy: () => boolean;
  readonly #askToRepeat: () => void;
  #gemini: GeminiTurns | null = null;

  #owner: TurnState["owner"] = "interviewer";
  #seq = 0;
  /** The `seq` of the candidate's open turn: the browser tags its audio with it. */
  #candidateSeq = -1;
  #spoke = false;
  #protected = false;
  #pendingSeconds: number | null | undefined;
  #keepWindow = false;
  #windowEndsAt: number | null = null;
  #windowTimer: NodeJS.Timeout | null = null;
  #tailTimer: NodeJS.Timeout | null = null;
  #watchdog: NodeJS.Timeout | null = null;
  #stuckTimer: NodeJS.Timeout | null = null;
  /** When the interviewer last stopped speaking. */
  #spokeUntil = 0;
  /** When handOver was last called (0: since then the controller asked for a line). */
  #handOverAt = 0;
  /** Set when the candidate's turn ends, until the interviewer is heard replying. */
  #awaitingReply: { retried: boolean } | null = null;
  #replyTimer: NodeJS.Timeout | null = null;
  #silentCheckTimer: NodeJS.Timeout | null = null;
  /** The interviewer's lines (speech handles) that haven't finished yet. */
  #pendingSpeeches = 0;
  #turnAudio: TurnAudio = emptyTurnAudio(false);
  #lastPieceWaiters: (() => void)[] = [];
  /** Pieces that arrived after their turn had ended, since the last log. */
  #latePieces = 0;
  #turnOpenedAt = 0;
  #bargeInAt = 0;
  /** Loudest sample of the last finished candidate turn (starts loud: no turn yet). */
  #lastTurnPeak = 32767;
  #disposed = false;

  constructor(opts: {
    session: voice.AgentSession;
    room: Room;
    logger: Logger;
    echoTailMs: number;
    /** Dev: save each candidate turn here as a WAV file, exactly as Gemini got it. */
    audioDir?: string;
    /** Answer time when the interviewer didn't pick one (null: no limit). */
    defaultSeconds: () => number | null;
    /** Never give more than this (the rest of the round plus overtime), or null for no cap. */
    maxSeconds: () => number | null;
    onAnswerTimeUp: (info: AnswerTimeUp) => void;
    /** Whether the interviewer's last words ended with a question. */
    lastLineWasQuestion: () => boolean;
    /** The private note that goes with a finished answer (time left, plus `extra`). */
    turnNote: (extra?: string) => string | null;
    /** A stage change or the goodbye is in progress: the interviewer's silence is expected. */
    isBusy: () => boolean;
    /** Make the interviewer ask the candidate to say their answer again. */
    askToRepeat: () => void;
  }) {
    this.#session = opts.session;
    this.#room = opts.room;
    this.#logger = opts.logger;
    this.#echoTailMs = opts.echoTailMs;
    this.#audioDir = opts.audioDir;
    this.#defaultSeconds = opts.defaultSeconds;
    this.#maxSeconds = opts.maxSeconds;
    this.#onAnswerTimeUp = opts.onAnswerTimeUp;
    this.#lastLineWasQuestion = opts.lastLineWasQuestion;
    this.#turnNote = opts.turnNote;
    this.#isBusy = opts.isBusy;
    this.#askToRepeat = opts.askToRepeat;

    this.#session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => this.#onAgentState(ev.oldState, ev.newState));
    this.#session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
      if (ev.newState === "speaking" && this.#owner === "candidate") this.#spoke = true;
    });
    // A reply that finishes without the interviewer ever speaking had no sound (text only, or
    // only a tool call).
    this.#session.on(voice.AgentSessionEventTypes.SpeechCreated, ({ speechHandle }) => {
      this.#pendingSpeeches++;
      speechHandle.addDoneCallback(() => {
        this.#pendingSpeeches = Math.max(0, this.#pendingSpeeches - 1);
        if (this.#awaitingReply) this.#checkSilentReply();
      });
    });
  }

  get owner(): TurnState["owner"] {
    return this.#owner;
  }

  /** Whether LiveKit's voice detector heard the candidate speak since their current turn began. */
  get candidateSpoke(): boolean {
    return this.#spoke;
  }

  /** The candidate's turn is open with an answer clock running (check-ins would only disturb them). */
  get counting(): boolean {
    return this.#owner === "candidate" && this.#windowEndsAt !== null;
  }

  /** No sound at all reached Gemini in the candidate's latest turn (nor in the open one). */
  get silentTurn(): boolean {
    const open = this.#owner === "candidate" ? this.#turnAudio.peak : 0;
    return Math.max(open, this.#lastTurnPeak) < SILENT_PEAK;
  }

  /** The Gemini side of each turn (see gemini-turns.ts). */
  connectGemini(gemini: GeminiTurns): void {
    this.#gemini = gemini;
  }

  /** The interviewer speaks first. */
  start(): void {
    this.#session.input.setAudioEnabled(false);
    this.#publish(null);
    // If the greeting never plays, don't leave the candidate waiting.
    this.#watchdog = setTimeout(() => {
      if (this.#owner === "interviewer" && this.#session.agentState !== "speaking") this.#openCandidate("watchdog");
    }, 15_000);
  }

  /** A piece of the candidate's mic audio from their browser, tagged with the turn it belongs to. */
  candidateAudio({ seq, flags, pcm }: { seq: number; flags: number; pcm: Int16Array }): void {
    if (this.#disposed) return;
    if (this.#owner !== "candidate" || seq !== this.#candidateSeq) {
      // Arrived after its turn ended: the connection is slow (logged with the next turn).
      if (seq < this.#seq) this.#latePieces++;
      return;
    }
    const a = this.#turnAudio;
    if (pcm.length > 0) {
      this.#gemini?.sendAudio(pcm);
      a.packets++;
      a.samples += pcm.length;
      for (let i = 0; i < pcm.length; i++) {
        const s = pcm[i]!;
        a.sumSquares += s * s;
        if (s > a.peak || -s > a.peak) a.peak = Math.abs(s);
      }
      if (a.recording && a.samples <= MAX_RECORDED_SEC * RATE) a.recording.push(pcm);
    }
    if (flags & MIC_FINAL) {
      a.last = true;
      for (const resolve of this.#lastPieceWaiters.splice(0)) resolve();
    }
  }

  /** From the handOver tool: how long the candidate gets for the answer to the question just asked. */
  setNextAnswerWindow(seconds: number | null): void {
    this.#pendingSeconds = seconds;
    this.#keepWindow = false;
    this.#handOverAt = Date.now();
  }

  /** The next interviewer line is a check-in, not a new question: keep the candidate's answer clock. */
  keepWindow(): void {
    this.#keepWindow = true;
    this.expectLine();
  }

  /** The controller is asking for a line: it's not filler, even right after handOver. */
  expectLine(): void {
    this.#handOverAt = 0;
  }

  /**
   * Speech starting right after handOver, before the candidate said anything, is Gemini's reply to
   * the tool result. Only when the interviewer's last words were a question: if handOver came
   * first, the question itself is still to come.
   */
  #isFillerAfterHandOver(): boolean {
    // handOver is called when Gemini finishes generating the question, which can be seconds
    // before the question finishes playing: count from whichever came last.
    return (
      this.#handOverAt > 0 &&
      Date.now() - Math.max(this.#handOverAt, this.#spokeUntil) < FILLER_WINDOW_MS &&
      !this.#protected &&
      !(this.#owner === "candidate" && this.#spoke) &&
      this.#lastLineWasQuestion()
    );
  }

  /** For the Gemini patch: a reply starting now is filler after handOver and shouldn't play. */
  isFillerNow(): boolean {
    const filler = this.#isFillerAfterHandOver();
    if (filler) {
      this.#logger.info({}, "dropped Gemini's reply to handOver");
      this.#handOverAt = 0;
    }
    return filler;
  }

  /**
   * The controller is about to make the interviewer say something that mustn't be cut off (a
   * cut-in at time up, a transition, the goodbye): take the floor now and don't let a barge-in
   * stop that line.
   */
  takeForInterviewer(why = "interviewer line"): void {
    this.#protected = true;
    this.#handOverAt = 0;
    this.#toInterviewer(why);
  }

  /** The interviewer is about to say a line (a check-in, a review): the candidate's turn pauses. */
  yieldToInterviewer(why: string): void {
    this.#toInterviewer(why);
  }

  /** The candidate's browser heard them cut in ("wait, wait") over the interviewer. */
  bargeIn(): "ok" | "ignored" {
    if (this.#disposed || this.#owner !== "interviewer" || this.#protected) return "ignored";
    if (this.#session.agentState !== "speaking" && this.#tailTimer === null) return "ignored";
    try {
      void this.#session.interrupt({ force: true }).await.catch(() => {});
    } catch {
      // nothing playing any more
    }
    // The browser sends what it recorded from just before the cut-in, then the rest of the turn.
    this.#bargeInAt = Date.now();
    this.#openCandidate("barge-in");
    return "ok";
  }

  /**
   * "Done" from the candidate's browser: end their turn once its last piece of audio is in.
   * `extraFor` adds to the turn's note, given whether the voice detector heard them speak.
   */
  async candidateDone(extraFor: (spoke: boolean) => string | undefined): Promise<"committed" | "not_your_turn"> {
    this.#logger.info({ owner: this.#owner, seq: this.#candidateSeq }, "candidate clicked done");
    if (this.#owner !== "candidate") return "not_your_turn";
    const seq = this.#candidateSeq;
    if (!this.#turnAudio.last) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, LAST_PIECE_WAIT_MS);
        this.#lastPieceWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (this.#owner !== "candidate" || this.#candidateSeq !== seq) return "committed"; // ended meanwhile
    this.endCandidateTurn("done", extraFor(this.#spoke));
    return "committed";
  }

  /** Ends the candidate's turn (Done or time up): Gemini gets the note, then replies. */
  endCandidateTurn(why: string, extra?: string): void {
    if (this.#disposed || this.#owner !== "candidate") return;
    const note = this.#turnNote(extra);
    this.#toInterviewer(why);
    this.#gemini?.close(note);
    this.#awaitReply(false);
  }

  dispose(): void {
    this.#disposed = true;
    this.#clearWindow();
    for (const t of [this.#tailTimer, this.#watchdog, this.#stuckTimer, this.#replyTimer, this.#silentCheckTimer]) if (t) clearTimeout(t);
    for (const resolve of this.#lastPieceWaiters.splice(0)) resolve();
  }

  // ---- State changes -------------------------------------------------------------------------

  #onAgentState(oldState: string, newState: string): void {
    if (this.#disposed) return;
    if (oldState === "speaking") this.#spokeUntil = Date.now();
    if (this.#stuckTimer) clearTimeout(this.#stuckTimer);
    this.#stuckTimer = null;
    if (newState === "speaking") {
      if (this.#isFillerAfterHandOver()) {
        // Gemini answers every tool result; after handOver that "answer" is filler ("The
        // microphone is open.") spoken over the candidate's turn. Cut it right away.
        this.#logger.info({}, "dropped filler after handOver");
        this.#handOverAt = 0;
        try {
          void this.#session.interrupt({ force: true }).await.catch(() => {});
        } catch {
          // already over
        }
        if (this.#owner === "interviewer" && !this.#tailTimer) {
          this.#tailTimer = setTimeout(() => {
            this.#tailTimer = null;
            if (this.#owner === "interviewer" && this.#session.agentState !== "speaking") this.#openCandidate("interviewer done");
          }, this.#echoTailMs);
        }
        return;
      }
      if (this.#owner === "candidate" && Date.now() - this.#bargeInAt < LATE_AUDIO_AFTER_BARGE_IN_MS) {
        // Gemini can't answer while the candidate's turn is open (it waits for activityEnd). Right
        // after a cut-in this is the rest of the reply the candidate cut off, arriving late on a
        // slow connection: stop it and keep their turn.
        this.#logger.info({ seq: this.#candidateSeq }, "stopped late interviewer audio after a cut-in");
        try {
          void this.#session.interrupt({ force: true }).await.catch(() => {});
        } catch {
          // already over
        }
        return;
      }
      this.#replied();
      if (this.#watchdog) clearTimeout(this.#watchdog);
      if (this.#tailTimer) clearTimeout(this.#tailTimer);
      this.#tailTimer = null;
      this.#toInterviewer("interviewer speaking");
      return;
    }
    if (newState === "thinking" && this.#owner === "interviewer") {
      // A reply that never comes mustn't leave the candidate waiting.
      this.#stuckTimer = setTimeout(() => {
        this.#stuckTimer = null;
        if (this.#owner !== "interviewer" || this.#session.agentState !== "thinking") return;
        if (this.#awaitingReply) this.#onNoReply("stuck thinking");
        else this.#openCandidate("interviewer stuck thinking");
      }, STUCK_THINKING_MS);
      return;
    }
    if (newState === "listening" && this.#owner === "interviewer") {
      // Waiting for the reply to the candidate's answer: it decides what happens next.
      if (this.#awaitingReply) return;
      // Before the interviewer has said anything (the greeting is coming), the watchdog covers it.
      if (this.#spokeUntil === 0) return;
      // Echo of the last words is still on its way back from the candidate's speakers (also when
      // the interviewer went speaking -> thinking -> listening, e.g. after handOver).
      if (this.#tailTimer) clearTimeout(this.#tailTimer);
      const delay = Math.max(0, this.#echoTailMs - (Date.now() - this.#spokeUntil));
      this.#tailTimer = setTimeout(() => {
        this.#tailTimer = null;
        if (this.#session.agentState !== "listening" || this.#owner !== "interviewer") return;
        this.#openCandidate("interviewer done");
      }, delay);
    }
  }

  #toInterviewer(why: string): void {
    // The clock stops; when it ends is kept, for a check-in that keeps the candidate's time.
    if (this.#windowTimer) clearTimeout(this.#windowTimer);
    this.#windowTimer = null;
    if (this.#owner === "candidate") this.#logTurnAudio(why);
    if (this.#owner === "candidate" || this.#seq === 0) {
      this.#session.input.setAudioEnabled(false);
      this.#owner = "interviewer";
      this.#publish(null);
    }
  }

  #openCandidate(why: string): void {
    if (this.#disposed) return;
    if (this.#tailTimer) clearTimeout(this.#tailTimer);
    this.#tailTimer = null;
    this.#protected = false;
    this.#cancelReplyWait();
    // LiveKit's voice detector still listens to the call's audio track, for the check-ins and
    // for knowing whether they spoke; Gemini gets the browser's raw audio (candidateAudio).
    this.#session.input.setAudioEnabled(true);
    this.#gemini?.open();
    this.#owner = "candidate";
    this.#spoke = false;
    this.#turnAudio = emptyTurnAudio(Boolean(this.#audioDir));
    this.#turnOpenedAt = Date.now();

    let seconds: number | null;
    const now = Date.now();
    if (this.#keepWindow && this.#windowEndsAt !== null) {
      seconds = Math.max(5, Math.round((this.#windowEndsAt - now) / 1000));
    } else {
      seconds = this.#pendingSeconds !== undefined ? this.#pendingSeconds : this.#defaultSeconds();
    }
    const cap = this.#maxSeconds();
    if (seconds !== null && cap !== null) seconds = Math.max(5, Math.min(seconds, cap));
    this.#pendingSeconds = undefined;
    this.#keepWindow = false;
    this.#windowEndsAt = seconds !== null ? now + seconds * 1000 : null;
    if (this.#windowTimer) clearTimeout(this.#windowTimer);
    this.#windowTimer = seconds !== null ? setTimeout(() => this.#onWindowEnd(), seconds * 1000) : null;
    this.#candidateSeq = this.#publish(seconds);
    this.#logger.info({ why, answerSeconds: seconds, seq: this.#candidateSeq }, "candidate's turn");
  }

  #onWindowEnd(): void {
    this.#windowTimer = null;
    if (this.#owner !== "candidate" || this.#disposed) return;
    this.#windowEndsAt = null;
    const info = { spoke: this.#spoke, speakingNow: this.#session.userState === "speaking" };
    this.#logger.info(info, "candidate's answer time is up");
    this.#onAnswerTimeUp(info);
  }

  #clearWindow(): void {
    if (this.#windowTimer) clearTimeout(this.#windowTimer);
    this.#windowTimer = null;
    this.#windowEndsAt = null;
  }

  // ---- The interviewer's reply ---------------------------------------------------------------

  #awaitReply(retried: boolean): void {
    this.#awaitingReply = { retried };
    if (this.#replyTimer) clearTimeout(this.#replyTimer);
    this.#replyTimer = setTimeout(() => {
      this.#replyTimer = null;
      this.#onNoReply("no reply in time");
    }, REPLY_TIMEOUT_MS);
  }

  #replied(): void {
    this.#cancelReplyWait();
  }

  #cancelReplyWait(): void {
    this.#awaitingReply = null;
    if (this.#replyTimer) clearTimeout(this.#replyTimer);
    if (this.#silentCheckTimer) clearTimeout(this.#silentCheckTimer);
    this.#replyTimer = null;
    this.#silentCheckTimer = null;
  }

  /** A line ended while waiting for the reply: if nothing else is coming, it had no speech. */
  #checkSilentReply(): void {
    if (this.#silentCheckTimer) clearTimeout(this.#silentCheckTimer);
    this.#silentCheckTimer = setTimeout(() => {
      this.#silentCheckTimer = null;
      if (this.#pendingSpeeches === 0 && this.#session.agentState !== "speaking") this.#onNoReply("reply had no speech");
    }, SILENT_REPLY_GRACE_MS);
  }

  #onNoReply(why: string): void {
    const waiting = this.#awaitingReply;
    if (!waiting || this.#disposed || this.#owner !== "interviewer") return;
    if (this.#isBusy()) {
      // Moving to the next stage, or saying goodbye: the next line comes from there.
      this.#cancelReplyWait();
      return;
    }
    if (this.#session.agentState === "speaking") return;
    this.#logger.warn({ why, retried: waiting.retried }, "the interviewer's reply had no speech");
    if (!waiting.retried) {
      this.#awaitReply(true);
      this.expectLine();
      this.#askToRepeat();
      return;
    }
    this.#cancelReplyWait();
    this.#openCandidate("no reply");
  }

  // ---- Helpers -------------------------------------------------------------------------------

  /** Publishes who has the floor; returns the new turn's seq. */
  #publish(seconds: number | null): number {
    const state: TurnState = { owner: this.#owner, seconds, seq: ++this.#seq };
    void this.#room.localParticipant?.setAttributes({ [ATTRIBUTES.turn]: JSON.stringify(state) }).catch(() => {});
    return state.seq;
  }

  /** What Gemini heard in the turn that just ended: length and loudness, plus a WAV file in dev. */
  #logTurnAudio(why: string): void {
    const a = this.#turnAudio;
    const db = (v: number) => (v > 0 ? Math.round(20 * Math.log10(v / 32768)) : -120);
    const rms = a.samples ? Math.sqrt(a.sumSquares / a.samples) : 0;
    this.#logger.info(
      {
        why,
        seq: this.#candidateSeq,
        // How long the turn was open, and how much audio arrived in it: far less means the
        // candidate's connection is slow (their audio arrives late, or not at all).
        turnSeconds: Math.round((Date.now() - this.#turnOpenedAt) / 100) / 10,
        seconds: Math.round((a.samples / RATE) * 10) / 10,
        packets: a.packets,
        rmsDbfs: db(rms),
        peakDbfs: db(a.peak),
        lastPiece: a.last,
        spoke: this.#spoke,
        latePieces: this.#latePieces,
      },
      "candidate turn audio",
    );
    this.#latePieces = 0;
    if (this.#audioDir && a.recording?.length) {
      try {
        mkdirSync(this.#audioDir, { recursive: true });
        const file = join(this.#audioDir, `turn-${new Date().toISOString().replace(/[:.]/g, "-")}-${this.#candidateSeq}.wav`);
        writeFileSync(file, wav(a.recording));
      } catch (error) {
        this.#logger.warn({ error: error instanceof Error ? error.message : String(error) }, "couldn't save the turn audio");
      }
    }
    this.#lastTurnPeak = a.peak;
    this.#turnAudio = emptyTurnAudio(false);
  }
}

/** 16 kHz mono 16-bit WAV. */
function wav(chunks: Int16Array[]): Buffer {
  const bytes = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = Buffer.alloc(44 + bytes);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(36 + bytes, 4);
  out.write("WAVEfmt ", 8, "ascii");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(RATE, 24);
  out.writeUInt32LE(RATE * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36, "ascii");
  out.writeUInt32LE(bytes, 40);
  let offset = 44;
  for (const c of chunks) {
    Buffer.from(c.buffer, c.byteOffset, c.byteLength).copy(out, offset);
    offset += c.byteLength;
  }
  return out;
}
