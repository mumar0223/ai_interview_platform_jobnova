import { voice } from "@livekit/agents";
import {
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  type Room,
  RoomEvent,
  TrackKind,
  TrackSource,
  VideoBufferType,
  type VideoFrame,
  VideoStream,
} from "@livekit/rtc-node";
import sharp from "sharp";

type Logger = { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };

/** Frames per second sent to Gemini: camera is for reading the room, screen is for reading code. */
const CAMERA_INTERVAL_MS = 1000;
const SCREEN_INTERVAL_MS = 1000;
const CAMERA_MAX_SIDE = 640;
const SCREEN_MAX_SIDE = 1280;

/** Minimal view of the Gemini realtime session's internal client-event queue. */
type ClientEventSink = { sendClientEvent: (event: { type: "realtime_input"; value: object }) => void };

/**
 * Sends the candidate's video to Gemini Live: the camera normally, the shared screen while
 * screen sharing is on. The LiveKit Google plugin doesn't forward video yet (its pushVideo is a
 * no-op), so frames are JPEG-encoded here and sent as realtime video input. Like the reference
 * app, frames go only while the candidate has the floor (`isListening`), together with their
 * audio.
 *
 * Gemini Live caps audio+video sessions at 2 minutes unless context window compression is on,
 * so the realtime model must be created with contextWindowCompression.
 */
export class CandidateVision {
  #session: voice.AgentSession;
  #room: Room;
  #logger: Logger;
  #isListening: () => boolean;
  #streams = new Map<TrackSource, { stream: VideoStream; latest?: VideoFrame }>();
  #timer?: NodeJS.Timeout;
  #encoding = false;
  #framesSent = 0;
  #closed = false;

  constructor(session: voice.AgentSession, room: Room, logger: Logger, isListening: () => boolean) {
    this.#session = session;
    this.#room = room;
    this.#logger = logger;
    this.#isListening = isListening;
  }

  start(candidateIdentity: string): void {
    const onSubscribed = (track: RemoteTrack, pub: RemoteTrackPublication, participant: RemoteParticipant) => {
      if (participant.identity !== candidateIdentity || track.kind !== TrackKind.KIND_VIDEO) return;
      const source = pub.source ?? TrackSource.SOURCE_CAMERA;
      this.#watch(source, track);
    };
    const onUnsubscribed = (_track: RemoteTrack, pub: RemoteTrackPublication, participant: RemoteParticipant) => {
      if (participant.identity !== candidateIdentity) return;
      this.#unwatch(pub.source ?? TrackSource.SOURCE_CAMERA);
    };
    this.#room.on(RoomEvent.TrackSubscribed, onSubscribed);
    this.#room.on(RoomEvent.TrackUnsubscribed, onUnsubscribed);

    // Tracks that were already subscribed before we started listening.
    const participant = this.#room.remoteParticipants.get(candidateIdentity);
    for (const pub of participant?.trackPublications.values() ?? []) {
      if (pub.track && pub.kind === TrackKind.KIND_VIDEO) this.#watch(pub.source ?? TrackSource.SOURCE_CAMERA, pub.track);
    }
    this.#schedule();
  }

  /** True while the candidate is sharing their screen. */
  get screenSharing(): boolean {
    return this.#streams.has(TrackSource.SOURCE_SCREENSHARE);
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#timer);
    for (const source of [...this.#streams.keys()]) this.#unwatch(source);
  }

  #watch(source: TrackSource, track: RemoteTrack): void {
    this.#unwatch(source);
    const stream = new VideoStream(track);
    const entry: { stream: VideoStream; latest?: VideoFrame } = { stream };
    this.#streams.set(source, entry);
    this.#logger.info({ source: TrackSource[source] }, "watching candidate video");
    void (async () => {
      try {
        for await (const ev of stream) entry.latest = ev.frame;
      } catch {
        // stream closed
      }
    })();
  }

  #unwatch(source: TrackSource): void {
    const entry = this.#streams.get(source);
    if (!entry) return;
    this.#streams.delete(source);
    void entry.stream.cancel().catch(() => {});
    this.#logger.info({ source: TrackSource[source] }, "stopped watching candidate video");
  }

  #schedule(): void {
    if (this.#closed) return;
    const interval = this.screenSharing ? SCREEN_INTERVAL_MS : CAMERA_INTERVAL_MS;
    this.#timer = setTimeout(() => {
      void this.#tick().finally(() => this.#schedule());
    }, interval);
  }

  async #tick(): Promise<void> {
    if (this.#encoding || !this.#isListening()) return;
    const screen = this.#streams.get(TrackSource.SOURCE_SCREENSHARE);
    const entry = screen ?? this.#streams.get(TrackSource.SOURCE_CAMERA);
    const frame = entry?.latest;
    if (!frame) return;
    entry.latest = undefined; // only send fresh frames
    const sink = this.#realtimeSink();
    if (!sink) return;

    this.#encoding = true;
    try {
      const data = await encodeJpeg(frame, screen ? SCREEN_MAX_SIDE : CAMERA_MAX_SIDE);
      sink.sendClientEvent({ type: "realtime_input", value: { video: { mimeType: "image/jpeg", data } } });
      if (++this.#framesSent === 1) this.#logger.info({ source: screen ? "screen" : "camera" }, "first video frame sent to Gemini");
    } catch (error) {
      this.#logger.warn({ error: error instanceof Error ? error.message : String(error) }, "failed to send video frame");
    } finally {
      this.#encoding = false;
    }
  }

  #realtimeSink(): ClientEventSink | undefined {
    try {
      const rt = this.#session.currentAgent.getActivityOrThrow().realtimeLLMSession as unknown;
      if (rt && typeof (rt as ClientEventSink).sendClientEvent === "function") return rt as ClientEventSink;
    } catch {
      // no active agent yet, or between handoffs
    }
    return undefined;
  }
}

async function encodeJpeg(frame: VideoFrame, maxSide: number): Promise<string> {
  const rgba = frame.convert(VideoBufferType.RGBA);
  const scale = Math.min(1, maxSide / Math.max(rgba.width, rgba.height));
  const buffer = await sharp(Buffer.from(rgba.data.buffer, rgba.data.byteOffset, rgba.data.byteLength), {
    raw: { width: rgba.width, height: rgba.height, channels: 4 },
  })
    .resize(Math.round(rgba.width * scale), Math.round(rgba.height * scale))
    .jpeg({ quality: 70 })
    .toBuffer();
  return buffer.toString("base64");
}
