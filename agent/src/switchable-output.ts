import { voice } from "@livekit/agents";
import type { AudioFrame } from "@livekit/rtc-node";

/**
 * The interviewer's voice output, which can move from the Tavus avatar to the room in the middle
 * of a call (the avatar left, for example because the Tavus minutes ran out). LiveKit wraps the
 * session's audio output when the session starts (to time the transcript), so that output can't
 * be replaced later; this one stays in place and forwards to a target that can change.
 *
 * Playback events come from the current target. A line still playing on the old target when it
 * switches counts as interrupted: the avatar that was playing it is gone.
 */
export class SwitchableAudioOutput extends voice.AudioOutput {
  #target: voice.AudioOutput;
  #detach: () => void = () => {};

  constructor(target: voice.AudioOutput) {
    super(target.sampleRate, undefined, { pause: false });
    this.#target = target;
    this.#attach(target);
  }

  get target(): voice.AudioOutput {
    return this.#target;
  }

  override get _playbackStartIsEstimated(): boolean {
    return this.#target._playbackStartIsEstimated;
  }

  override async captureFrame(frame: AudioFrame): Promise<void> {
    await super.captureFrame(frame);
    await this.#target.captureFrame(frame);
  }

  override flush(): void {
    super.flush();
    this.#target.flush();
  }

  clearBuffer(): void {
    this.#target.clearBuffer();
  }

  override _markInputTruncated(): void {
    this.#target._markInputTruncated();
  }

  override abandonOpenSegment(): void {
    super.abandonOpenSegment();
    this.#target.abandonOpenSegment();
  }

  override onAttached(): void {
    this.#target.onAttached();
  }

  override onDetached(): void {
    this.#target.onDetached();
  }

  /** Plays everything from now on through `next`. */
  switchTo(next: voice.AudioOutput): void {
    if (next === this.#target) return;
    this.#detach();
    const unfinished = this.pendingPlayoutSegments;
    this.#target = next;
    this.#attach(next);
    // Started on the old target, which will never report them done.
    super.abandonOpenSegment();
    for (let i = 0; i < unfinished; i++) this.onPlaybackFinished({ playbackPosition: 0, interrupted: true });
  }

  #attach(target: voice.AudioOutput): void {
    const started = (ev: voice.PlaybackStartedEvent) => this.onPlaybackStarted(ev.createdAt);
    // Right after a switch the new target can report the end of a line it barely started, one
    // already reported done here.
    const finished = (ev: voice.PlaybackFinishedEvent) => {
      if (this.pendingPlayoutSegments > 0) this.onPlaybackFinished(ev);
    };
    const progressed = (ev: voice.PlaybackProgressedEvent) => this.onPlaybackProgressed(ev);
    target.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, started);
    target.on(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, finished);
    target.on(voice.AudioOutput.EVENT_PLAYBACK_PROGRESSED, progressed);
    this.#detach = () => {
      target.off(voice.AudioOutput.EVENT_PLAYBACK_STARTED, started);
      target.off(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, finished);
      target.off(voice.AudioOutput.EVENT_PLAYBACK_PROGRESSED, progressed);
    };
  }
}
