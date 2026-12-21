import { ATTRIBUTES, type TurnState } from "@jobnova/shared";
import { voice } from "@livekit/agents";
import {
  AudioStream,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  type Room,
  RoomEvent,
  TrackKind,
  TrackSource,
} from "@livekit/rtc-node";

type Logger = { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };

const RATE = 16000;
/**
 * Audio replayed to Gemini when the candidate barges in, so it hears the start ("wait…"). Covers
 * the browser's detection window plus the RPC round trip.
 */
const BARGE_IN_PREROLL_MS = 900;
/** If the interviewer "thinks" this long after its turn without speaking, give the floor back. */
const STUCK_THINKING_MS = 10_000;
/** Speech this soon after handOver, before the candidate answers, is filler (see below). */
const FILLER_WINDOW_MS = 5000;
/** The interviewer's echo has died down this long after it stops speaking. */
const ECHO_FADE_MS = 300;

export type AnswerTimeUp = { spoke: boolean; speakingNow: boolean };

/**
 * Who has the floor.
 *
 * - The interviewer's turn: the candidate's audio is switched off toward the AI, so echo from
 *   their speakers, fans or keyboards can't stop the interviewer or reach Gemini as an answer.
 *   The candidate's browser compares their mic with what the interviewer is playing and calls
 *   `bargeIn` only for a clear spike above the expected echo, like "wait, wait".
 * - The candidate's turn: opens when the interviewer stops (after a short echo tail). The AI can't
 *   talk until it ends: the candidate clicks Done, finishes naturally (LiveKit's turn detector),
 *   or the answer time the interviewer gave them runs out.
 */
export class FloorControl {
  readonly #session: voice.AgentSession;
  readonly #room: Room;
  readonly #logger: Logger;
  readonly #echoTailMs: number;
  readonly #defaultSeconds: () => number | null;
  readonly #maxSeconds: () => number | null;
  readonly #onAnswerTimeUp: (info: AnswerTimeUp) => void;
  #injectAudio: (pcm: Int16Array) => void = () => {};
  #clearPreroll: () => void = () => {};
  #beginTurn: () => void = () => {};

  #owner: TurnState["owner"] = "interviewer";
  #seq = 0;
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
  /** When the candidate last started speaking, and when the latest reply was created. */
  #userSpeechAt = 0;
  #replyCreatedAt = 0;
  /** When handOver was last called (0: since then the controller asked for a line). */
  #handOverAt = 0;
  readonly #lastLineWasQuestion: () => boolean;
  #disposed = false;

  /** The candidate's last moments of audio, to replay the start of a barge-in (or of a quick answer). */
  #recentAudio: { at: number; pcm: Int16Array }[] = [];
  #recentAudioMs = 0;
  #streamTrackSid: string | null = null;

  constructor(opts: {
    session: voice.AgentSession;
    room: Room;
    logger: Logger;
    echoTailMs: number;
    /** Answer time when the interviewer didn't pick one (null: no limit). */
    defaultSeconds: () => number | null;
    /** Never give more than this (the rest of the round plus overtime), or null for no cap. */
    maxSeconds: () => number | null;
    onAnswerTimeUp: (info: AnswerTimeUp) => void;
    /** Whether the interviewer's last words ended with a question. */
    lastLineWasQuestion: () => boolean;
  }) {
    this.#lastLineWasQuestion = opts.lastLineWasQuestion;
    this.#session = opts.session;
    this.#room = opts.room;
    this.#logger = opts.logger;
    this.#echoTailMs = opts.echoTailMs;
    this.#defaultSeconds = opts.defaultSeconds;
    this.#maxSeconds = opts.maxSeconds;
    this.#onAnswerTimeUp = opts.onAnswerTimeUp;

    this.#session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => this.#onAgentState(ev.oldState, ev.newState));
    this.#session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
      if (ev.newState === "speaking") {
        this.#userSpeechAt = Date.now();
        if (this.#owner === "candidate") this.#spoke = true;
      }
    });
    this.#session.on(voice.AgentSessionEventTypes.SpeechCreated, () => {
      this.#replyCreatedAt = Date.now();
    });
  }

  get owner(): TurnState["owner"] {
    return this.#owner;
  }

  /** Whether the candidate has said anything since their current turn began. */
  get candidateSpoke(): boolean {
    return this.#spoke;
  }

  /** Hooks into the Gemini patch: replay audio before a turn opens, and drop stale buffered audio. */
  connectGemini(hooks: { injectAudio: (pcm: Int16Array) => void; clearPreroll: () => void; beginTurn: () => void }): void {
    this.#injectAudio = hooks.injectAudio;
    this.#clearPreroll = hooks.clearPreroll;
    this.#beginTurn = hooks.beginTurn;
  }

  /** The interviewer speaks first: keep the candidate's audio off until its greeting is done. */
  start(): void {
    this.#session.input.setAudioEnabled(false);
    this.#publish(null);
    // If the greeting never plays, don't leave the candidate muted.
    this.#watchdog = setTimeout(() => {
      if (this.#owner === "interviewer" && this.#session.agentState !== "speaking") this.#openCandidate("watchdog");
    }, 15_000);
  }

  /** Keeps the candidate's last moments of mic audio, for replaying the start of a barge-in. */
  watchCandidate(participant: RemoteParticipant): void {
    const tryStart = (track: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) => {
      if (p.identity !== participant.identity || pub.source !== TrackSource.SOURCE_MICROPHONE || track.kind !== TrackKind.KIND_AUDIO) return;
      if (this.#streamTrackSid === track.sid) return;
      this.#streamTrackSid = track.sid ?? null;
      void this.#bufferAudio(track);
    };
    this.#room.on(RoomEvent.TrackSubscribed, tryStart);
    for (const pub of participant.trackPublications.values()) {
      if (pub.track) tryStart(pub.track as RemoteTrack, pub as RemoteTrackPublication, participant);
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
      !this.#spokeSinceHandOver() &&
      this.#lastLineWasQuestion()
    );
  }

  #spokeSinceHandOver(): boolean {
    return this.#owner === "candidate" && this.#spoke;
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
   * The controller is about to make the interviewer say something (a cut-in at time up, a
   * transition, the goodbye): take the floor now so the candidate's speech can't start a new turn,
   * and don't let a barge-in stop that line.
   */
  takeForInterviewer(): void {
    this.#protected = true;
    this.#handOverAt = 0;
    this.#toInterviewer();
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
    this.#openCandidate("barge-in", concat(this.#recentAudio.map((c) => c.pcm)));
    // Tell Gemini right away that the candidate is talking (its reply was interrupted).
    this.#beginTurn();
    return "ok";
  }

  /** "Done" from the candidate's browser. */
  async candidateDone(): Promise<"committed" | "nothing_said" | "not_your_turn"> {
    if (this.#owner !== "candidate" || this.#session.agentState === "speaking") return "not_your_turn";
    if (this.#session.agentState === "thinking") return "committed"; // the reply is already coming
    if (!this.#spoke && this.#session.userState !== "speaking") return "nothing_said";
    this.#logger.info({}, "candidate clicked done");
    this.#clearWindow();
    // Committing while the voice detector still hears the last word made LiveKit see a second,
    // empty turn a moment later, which cancelled the reply. Let it register the end first, and
    // don't commit at all if the turn already ended by itself and the reply is on its way.
    const until = Date.now() + 1500;
    while (this.#session.userState === "speaking" && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 150));
    if (this.#owner !== "candidate" || this.#session.agentState !== "listening") return "committed";
    if (this.#replyCreatedAt > this.#userSpeechAt) return "committed";
    this.#session.commitUserTurn();
    return "committed";
  }

  dispose(): void {
    this.#disposed = true;
    this.#clearWindow();
    if (this.#tailTimer) clearTimeout(this.#tailTimer);
    if (this.#watchdog) clearTimeout(this.#watchdog);
    if (this.#stuckTimer) clearTimeout(this.#stuckTimer);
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
      if (this.#watchdog) clearTimeout(this.#watchdog);
      if (this.#tailTimer) clearTimeout(this.#tailTimer);
      this.#tailTimer = null;
      this.#toInterviewer();
      return;
    }
    if (newState === "thinking" && this.#owner === "interviewer") {
      // A reply that never comes mustn't leave the candidate muted.
      this.#stuckTimer = setTimeout(() => {
        this.#stuckTimer = null;
        if (this.#owner === "interviewer" && this.#session.agentState === "thinking") this.#openCandidate("interviewer stuck thinking");
      }, STUCK_THINKING_MS);
      return;
    }
    // Before the interviewer has said anything (the greeting is coming), the watchdog covers it.
    if (newState === "listening" && this.#owner === "interviewer" && this.#spokeUntil > 0) {
      // Echo of the last words is still on its way back from the candidate's speakers (also when
      // the interviewer went speaking -> thinking -> listening, e.g. after handOver).
      if (this.#tailTimer) clearTimeout(this.#tailTimer);
      const delay = Math.max(0, this.#echoTailMs - (Date.now() - this.#spokeUntil));
      this.#tailTimer = setTimeout(() => {
        this.#tailTimer = null;
        if (this.#session.agentState !== "listening" || this.#owner !== "interviewer") return;
        // A quick answer may start inside the echo tail: keep what came after the echo died down
        // (Gemini only hears it if the candidate goes on speaking).
        const after = this.#spokeUntil + ECHO_FADE_MS;
        this.#openCandidate("interviewer done", concat(this.#recentAudio.filter((c) => c.at > after).map((c) => c.pcm)));
      }, delay);
    }
  }

  #toInterviewer(): void {
    if (this.#windowTimer) clearTimeout(this.#windowTimer);
    this.#windowTimer = null;
    if (this.#owner === "candidate" || this.#seq === 0) {
      this.#session.input.setAudioEnabled(false);
      this.#clearPreroll();
      this.#owner = "interviewer";
      this.#publish(null);
    }
  }

  #openCandidate(why: string, preroll?: Int16Array): void {
    if (this.#disposed) return;
    if (this.#tailTimer) clearTimeout(this.#tailTimer);
    this.#tailTimer = null;
    this.#protected = false;
    if (preroll?.length) this.#injectAudio(preroll);
    this.#session.input.setAudioEnabled(true);
    this.#owner = "candidate";
    this.#spoke = false;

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
    this.#logger.info({ why, answerSeconds: seconds }, "candidate's turn");
    this.#publish(seconds);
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

  #publish(seconds: number | null): void {
    const state: TurnState = { owner: this.#owner, seconds, seq: ++this.#seq };
    void this.#room.localParticipant?.setAttributes({ [ATTRIBUTES.turn]: JSON.stringify(state) }).catch(() => {});
  }

  async #bufferAudio(track: RemoteTrack): Promise<void> {
    const stream = new AudioStream(track, { sampleRate: RATE, numChannels: 1 });
    try {
      for await (const frame of stream) {
        if (this.#disposed || this.#streamTrackSid !== track.sid) break;
        this.#recentAudio.push({ at: Date.now(), pcm: new Int16Array(frame.data) });
        this.#recentAudioMs += (frame.data.length / RATE) * 1000;
        while (this.#recentAudioMs > BARGE_IN_PREROLL_MS && this.#recentAudio.length > 1) {
          const dropped = this.#recentAudio.shift()!;
          this.#recentAudioMs -= (dropped.pcm.length / RATE) * 1000;
        }
      }
    } catch (error) {
      this.#logger.warn({ error: error instanceof Error ? error.message : String(error) }, "candidate audio buffer ended");
    }
  }
}

function concat(chunks: Int16Array[]): Int16Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Int16Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}
