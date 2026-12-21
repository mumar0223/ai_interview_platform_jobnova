import type { InterviewStage } from "@jobnova/shared";
import { voice } from "@livekit/agents";

type Logger = { info: (obj: object, msg: string) => void };

/**
 * Seconds of shared silence before each check-in, counted from the end of the previous
 * interviewer line. Same in every interview length; coding gets longer because people think
 * quietly while they type.
 */
const LADDER_SEC = {
  talk: [15, 20, 25],
  coding: [40, 50, 60],
} as const;

export type Nudge = {
  level: 0 | 1 | 2;
  silentSec: number;
  stage: InterviewStage;
  /** The interviewer's last words were a question nobody answered yet. */
  afterQuestion: boolean;
  micMuted: boolean;
};

/**
 * Counts how long nobody has said anything and asks the interviewer to check in.
 *
 * "Nobody" comes from LiveKit's state: the candidate is speaking only when Silero VAD hears
 * speech, so steady background noise doesn't reset the counter; the interviewer counts as busy
 * while thinking or speaking. Each check-in escalates; after the third, it waits until the
 * candidate talks again. Their speech, pasted code, or a new stage resets the ladder. The
 * controller pauses it while the candidate's answer clock runs: then the clock ends the silence.
 */
export class SilenceWatch {
  #session: voice.AgentSession;
  #logger: Logger;
  #onNudge: (nudge: Nudge) => void;
  #isPaused: () => boolean;
  #getContext: () => { stage: InterviewStage; afterQuestion: boolean; micMuted: boolean };
  #level = 0;
  #timer: NodeJS.Timeout | null = null;
  #quietSince = 0;
  #disposed = false;

  constructor(opts: {
    session: voice.AgentSession;
    logger: Logger;
    onNudge: (nudge: Nudge) => void;
    /** True while silence shouldn't count (transition in progress, interview over). */
    isPaused: () => boolean;
    getContext: () => { stage: InterviewStage; afterQuestion: boolean; micMuted: boolean };
  }) {
    this.#session = opts.session;
    this.#logger = opts.logger;
    this.#onNudge = opts.onNudge;
    this.#isPaused = opts.isPaused;
    this.#getContext = opts.getContext;

    this.#session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
      if (ev.newState === "speaking") this.reset("candidate spoke");
      this.#update();
    });
    this.#session.on(voice.AgentSessionEventTypes.AgentStateChanged, () => this.#update());
  }

  /** Candidate did something (spoke, pasted code) or the stage changed: start the ladder over. */
  reset(_why: string): void {
    this.#level = 0;
    this.#update();
  }

  dispose(): void {
    this.#disposed = true;
    this.#clear();
  }

  #quiet(): boolean {
    const agent = this.#session.agentState;
    return (
      !this.#disposed &&
      !this.#isPaused() &&
      this.#session.userState !== "speaking" &&
      agent !== "speaking" &&
      agent !== "thinking" &&
      agent !== "initializing"
    );
  }

  #update(): void {
    if (!this.#quiet()) {
      this.#clear();
      return;
    }
    if (this.#timer || this.#level >= 3) return;
    const { stage } = this.#getContext();
    const ladder = stage === "coding" ? LADDER_SEC.coding : LADDER_SEC.talk;
    const waitSec = ladder[this.#level] ?? ladder[ladder.length - 1]!;
    this.#quietSince = Date.now();
    this.#timer = setTimeout(() => this.#fire(), waitSec * 1000);
  }

  #fire(): void {
    this.#timer = null;
    if (!this.#quiet()) return;
    const ctx = this.#getContext();
    const nudge: Nudge = {
      level: Math.min(this.#level, 2) as 0 | 1 | 2,
      silentSec: Math.round((Date.now() - this.#quietSince) / 1000),
      ...ctx,
    };
    this.#level++;
    this.#logger.info(nudge, "silence check-in");
    this.#onNudge(nudge);
  }

  #clear(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
