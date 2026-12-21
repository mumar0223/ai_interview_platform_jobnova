/**
 * A scripted candidate's microphone for the test scripts, sent the way the browser sends it
 * (components/interview/use-candidate-audio.ts):
 * - the call's mic track, which LiveKit's voice detector and the room listen to;
 * - the raw 16 kHz audio for Gemini, as MIC_AUDIO data packets of 40 ms, during the candidate's
 *   turn only and tagged with it, with the last piece flagged right before "Done";
 * - after a cut-in, the audio from just before it, like the browser.
 */
import { ATTRIBUTES, MIC_AUDIO, MIC_FINAL, RPC_BARGE_IN, RPC_DONE, type TurnState, encodeMicPacket } from "@jobnova/shared";
import {
  AudioFrame,
  AudioSource,
  LocalAudioTrack,
  type Participant,
  type Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
} from "@livekit/rtc-node";
import { readFileSync } from "node:fs";

export const RATE = MIC_AUDIO.sampleRate;
/** 20 ms. */
export const FRAME = 320;
const BARGE_IN_LEAD_MS = 700;
const BARGE_IN_WINDOW_MS = 3000;
const RECENT_MS = 2000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A 16 kHz mono s16le PCM file as 20 ms frames, `repeat` times over. */
export function pcmFrames(path: string, repeat = 1): Int16Array[] {
  const buf = readFileSync(path);
  const one = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
  const frames: Int16Array[] = [];
  for (let r = 0; r < repeat; r++) {
    for (let i = 0; i < one.length; i += FRAME) {
      const f = new Int16Array(FRAME);
      f.set(one.subarray(i, i + FRAME));
      frames.push(f);
    }
  }
  return frames;
}

function concat(parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export class CandidateMic {
  readonly #room: Room;
  readonly #source = new AudioSource(RATE, 1, 100);
  readonly #mix: (own: Int16Array | undefined) => Int16Array;
  #queue: Int16Array[] = [];
  #running = false;
  #speaking = false;
  #turn: TurnState | null = null;
  #agentIdentity = "";
  #sendingSeq: number | null = null;
  #finishedSeq: number | null = null;
  #pending: Int16Array[] = [];
  #pendingSamples = 0;
  #recent: { at: number; pcm: Int16Array }[] = [];
  #bargeInAt = 0;
  #lastBargeIn = 0;
  /** Seconds of audio sent for Gemini, per turn seq. */
  readonly sentSeconds = new Map<number, number>();
  /** Pieces dropped because the connection couldn't keep up. */
  droppedPieces = 0;
  #pendingSends = 0;

  /** `mix` builds each 20 ms mic frame from the candidate's own speech (e.g. adds speaker echo). */
  constructor(room: Room, opts: { mix?: (own: Int16Array | undefined) => Int16Array } = {}) {
    this.#room = room;
    this.#mix = opts.mix ?? ((own) => own ?? new Int16Array(FRAME));
    room.on(RoomEvent.ParticipantAttributesChanged, (_changed: Record<string, string>, p: Participant) => this.#onAttributes(p));
  }

  get agentIdentity(): string {
    return this.#agentIdentity;
  }
  get turn(): TurnState | null {
    return this.#turn;
  }
  /** The candidate's own speech is playing. */
  get speaking(): boolean {
    return this.#speaking;
  }
  get queued(): number {
    return this.#queue.length;
  }

  /** Publishes the mic track and starts the real-time pump (silence unless something is said). */
  async start(): Promise<void> {
    const track = LocalAudioTrack.createAudioTrack("mic", this.#source);
    const opts = new TrackPublishOptions();
    opts.source = TrackSource.SOURCE_MICROPHONE;
    await this.#room.localParticipant!.publishTrack(track, opts);
    for (const p of this.#room.remoteParticipants.values()) this.#onAttributes(p);
    this.#running = true;
    void this.#pump();
  }

  stop(): void {
    this.#running = false;
  }

  say(frames: Int16Array[]): void {
    this.#queue = [...frames];
  }
  async sayAndWait(frames: Int16Array[]): Promise<void> {
    this.say(frames);
    while (this.#queue.length) await sleep(20);
  }
  hush(): void {
    this.#queue = [];
  }

  /** "Done": the rest of the answer as its last piece, then the RPC. Returns the agent's answer. */
  async done(): Promise<string> {
    const seq = this.#sendingSeq;
    if (seq !== null) {
      this.#send(seq, MIC_FINAL, concat(this.#pending.splice(0)));
      this.#pendingSamples = 0;
      this.#sendingSeq = null;
      this.#finishedSeq = seq;
    }
    if (!this.#agentIdentity) return "no agent";
    return this.#room.localParticipant!
      .performRpc({ destinationIdentity: this.#agentIdentity, method: RPC_DONE, payload: "" })
      .catch((e: unknown) => `error ${String(e)}`);
  }

  /** The candidate cut in (the test's own detector heard it): ask the agent, like the browser. */
  async bargeIn(): Promise<string> {
    // The browser waits this long before asking again.
    if (Date.now() - this.#lastBargeIn < 1500) return "cooldown";
    this.#lastBargeIn = Date.now();
    this.#bargeInAt = Date.now();
    if (!this.#agentIdentity) return "no agent";
    const result = await this.#room.localParticipant!
      .performRpc({ destinationIdentity: this.#agentIdentity, method: RPC_BARGE_IN, payload: "" })
      .catch((e: unknown) => `error ${String(e)}`);
    if (result !== "ok") this.#bargeInAt = 0;
    return result;
  }

  #onAttributes(p: Participant): void {
    if (!p.attributes[ATTRIBUTES.stage]) return;
    this.#agentIdentity = p.identity;
    const raw = p.attributes[ATTRIBUTES.turn];
    if (!raw) return;
    const turn = JSON.parse(raw) as TurnState;
    if (turn.seq === this.#turn?.seq) return;
    this.#turn = turn;
    if (turn.owner !== "candidate") {
      this.#sendingSeq = null;
      this.#pending = [];
      this.#pendingSamples = 0;
      return;
    }
    if (this.#finishedSeq === turn.seq) return;
    this.#sendingSeq = turn.seq;
    const at = this.#bargeInAt;
    this.#bargeInAt = 0;
    if (at && Date.now() - at < BARGE_IN_WINDOW_MS) {
      const lead = this.#recent.filter((r) => r.at >= at - BARGE_IN_LEAD_MS).map((r) => r.pcm);
      for (let i = 0; i < lead.length; i += 2) this.#send(turn.seq, 0, concat(lead.slice(i, i + 2)));
    }
  }

  #send(seq: number, flags: number, pcm: Int16Array): void {
    if (!this.#agentIdentity) return;
    // Like the browser: on a slow connection, drop pieces beyond 2 s of backlog (never the last).
    if (this.#pendingSends >= 50 && !(flags & MIC_FINAL)) {
      this.droppedPieces++;
      return;
    }
    this.sentSeconds.set(seq, (this.sentSeconds.get(seq) ?? 0) + pcm.length / RATE);
    this.#pendingSends++;
    void this.#room.localParticipant!
      .publishData(encodeMicPacket(seq, flags, pcm), { reliable: true, topic: MIC_AUDIO.topic, destination_identities: [this.#agentIdentity] })
      .catch(() => {})
      .finally(() => this.#pendingSends--);
  }

  async #pump(): Promise<void> {
    let next = performance.now();
    while (this.#running) {
      const own = this.#queue.shift();
      this.#speaking = own !== undefined;
      const frame = this.#mix(own);
      await this.#source.captureFrame(new AudioFrame(frame, RATE, 1, FRAME));
      const now = Date.now();
      this.#recent.push({ at: now, pcm: frame });
      while (this.#recent.length && now - this.#recent[0]!.at > RECENT_MS) this.#recent.shift();
      const seq = this.#sendingSeq;
      if (seq !== null) {
        this.#pending.push(frame);
        this.#pendingSamples += frame.length;
        if (this.#pendingSamples >= MIC_AUDIO.chunkSamples) {
          this.#send(seq, 0, concat(this.#pending.splice(0)));
          this.#pendingSamples = 0;
        }
      }
      next += 20;
      const wait = next - performance.now();
      if (wait > 0) await sleep(wait);
    }
  }
}
