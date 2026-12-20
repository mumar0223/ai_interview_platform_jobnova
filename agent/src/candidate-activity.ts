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

/** RMS (16-bit) above which a 20 ms frame counts as speech; a quiet room sits well below. */
const SPEECH_RMS = 600;
/** Speech must last this long to count (skips clicks and short noises). */
const MIN_SPEECH_MS = 200;
/** Quiet this long ends a speech burst (normal pauses between words don't). */
const HANGOVER_MS = 700;

/**
 * Knows whether the candidate is talking right now, straight from their microphone audio.
 *
 * With Gemini's server-side turn detection the agent session only learns about the candidate's
 * speech when Gemini sends back a transcript, which is too late to decide whether a deadline
 * needs a cut-in. LiveKit's active-speaker events didn't reach the agent reliably either.
 */
export class CandidateActivity {
  #room: Room;
  #identity: string | null = null;
  #stream: AudioStream | null = null;
  #speaking = false;
  #burstStart = 0;
  #lastLoud = 0;
  #lastSpokeAt = 0;
  #off: (() => void) | null = null;

  constructor(room: Room) {
    this.#room = room;
  }

  get speaking(): boolean {
    return this.#speaking;
  }

  /** Time (ms epoch) the candidate last spoke, or 0. */
  get lastSpokeAt(): number {
    return this.#speaking ? Date.now() : this.#lastSpokeAt;
  }

  start(identity: string): void {
    this.#identity = identity;
    const onSubscribed = (track: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) => {
      if (p.identity === identity && track.kind === TrackKind.KIND_AUDIO && pub.source !== TrackSource.SOURCE_SCREENSHARE_AUDIO) {
        this.#watch(track);
      }
    };
    this.#room.on(RoomEvent.TrackSubscribed, onSubscribed);
    this.#off = () => this.#room.off(RoomEvent.TrackSubscribed, onSubscribed);

    const participant = this.#room.remoteParticipants.get(identity);
    for (const pub of participant?.trackPublications.values() ?? []) {
      if (pub.track && pub.kind === TrackKind.KIND_AUDIO && pub.source === TrackSource.SOURCE_MICROPHONE) this.#watch(pub.track);
    }
  }

  close(): void {
    this.#off?.();
    void this.#stream?.cancel().catch(() => {});
    this.#stream = null;
  }

  #watch(track: RemoteTrack): void {
    void this.#stream?.cancel().catch(() => {});
    const stream = new AudioStream(track, { sampleRate: 16000, numChannels: 1 });
    this.#stream = stream;
    void (async () => {
      try {
        for await (const frame of stream) this.#onFrame(frame.data);
      } catch {
        // stream closed
      }
    })();
  }

  #onFrame(samples: Int16Array): void {
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
    const rms = Math.sqrt(sum / Math.max(1, samples.length));
    const now = Date.now();

    if (rms > SPEECH_RMS) {
      if (this.#lastLoud === 0 || now - this.#lastLoud > HANGOVER_MS) this.#burstStart = now;
      this.#lastLoud = now;
      if (!this.#speaking && now - this.#burstStart >= MIN_SPEECH_MS) this.#speaking = true;
    } else if (this.#speaking && now - this.#lastLoud > HANGOVER_MS) {
      this.#speaking = false;
      this.#lastSpokeAt = this.#lastLoud;
    }
  }
}
