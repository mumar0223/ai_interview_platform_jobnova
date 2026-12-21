import type { JobContext } from "@livekit/agents";
import {
  AudioFrame,
  AudioSource,
  LocalAudioTrack,
  LocalVideoTrack,
  Room,
  TrackPublishOptions,
  TrackSource,
  VideoBufferType,
  VideoFrame,
  VideoSource,
} from "@livekit/rtc-node";

type Logger = { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };

/** The identity the Tavus plugin gives its avatar; the fake uses the same. */
export const FAKE_AVATAR_IDENTITY = "tavus-avatar-agent";
const RATE = 24_000;
const FRAME = RATE / 100; // 10 ms
const W = 320;
const H = 180;

/**
 * A stand-in for the Tavus avatar in tests (AVATAR_FAKE=true), costing no Tavus minutes. It joins
 * the room the way Tavus does, publishing on behalf of the interviewer: it receives the
 * interviewer's voice over LiveKit's avatar data-stream protocol (one byte stream per line on
 * "lk.audio_stream"), plays it on its own audio track in real time, reports each line with the
 * "lk.playback_finished" RPC, stops on "lk.clear_buffer", and shows a plain grey video. With
 * `leaveAfterSec` it leaves the call after that long, like an avatar whose minutes ran out.
 */
export async function startFakeAvatar(opts: {
  ctx: JobContext;
  room: Room;
  url: string;
  leaveAfterSec?: number;
  logger: Logger;
}): Promise<{ identity: string; close: () => Promise<void> }> {
  const { ctx, room, logger } = opts;
  const agentIdentity = room.localParticipant!.identity;
  const token = await ctx.createParticipantToken({
    identity: FAKE_AVATAR_IDENTITY,
    name: "Interviewer",
    kind: "agent",
    attributes: { "lk.publish_on_behalf": agentIdentity },
  });
  const avatar = new Room();
  await avatar.connect(opts.url, token, { autoSubscribe: false, dynacast: false });
  const me = avatar.localParticipant!;

  const audio = new AudioSource(RATE, 1, 1000);
  const audioOpts = new TrackPublishOptions();
  audioOpts.source = TrackSource.SOURCE_MICROPHONE;
  await me.publishTrack(LocalAudioTrack.createAudioTrack("fake-avatar-audio", audio), audioOpts);

  const video = new VideoSource(W, H);
  const grey = new VideoFrame(new Uint8Array(W * H * 4).fill(96), W, H, VideoBufferType.RGBA);
  const videoOpts = new TrackPublishOptions();
  videoOpts.source = TrackSource.SOURCE_CAMERA;
  await me.publishTrack(LocalVideoTrack.createVideoTrack("fake-avatar-video", video), videoOpts);
  const videoTimer = setInterval(() => video.captureFrame(grey), 100);

  let lines = 0;
  let clearedUpTo = 0;
  /** When everything queued so far will have played. */
  let playsUntil = 0;
  me.registerRpcMethod("lk.clear_buffer", async () => {
    clearedUpTo = lines;
    audio.clearQueue();
    playsUntil = 0;
    return "ok";
  });

  avatar.registerByteStreamHandler("lk.audio_stream", (reader, { identity }) => {
    if (identity !== agentIdentity) return;
    const line = ++lines;
    const cleared = () => clearedUpTo >= line;
    void (async () => {
      let played = 0;
      let broken = false;
      // Read the stream as fast as it comes (a slow reader broke it off), play it at its own pace.
      const queue: Uint8Array[] = [];
      let ended = false;
      const reading = (async () => {
        try {
          for await (const chunk of reader) queue.push(chunk.slice());
        } catch (error) {
          // The line still has to be reported, or the interviewer waits for it forever.
          broken = true;
          logger.warn({ error: error instanceof Error ? error.message : String(error) }, "fake avatar line broke off");
        } finally {
          ended = true;
        }
      })();
      let rest = new Int16Array(0);
      while (!ended || queue.length) {
        const bytes = queue.shift();
        if (!bytes) {
          await new Promise((r) => setTimeout(r, 10));
          continue;
        }
        if (cleared()) continue; // drain what's left of an interrupted line
        const merged = new Int16Array(rest.length + bytes.byteLength / 2);
        merged.set(rest);
        merged.set(new Int16Array(bytes.buffer, 0, bytes.byteLength / 2), rest.length);
        let offset = 0;
        for (; offset + FRAME <= merged.length && !cleared(); offset += FRAME) {
          await audio.captureFrame(new AudioFrame(merged.slice(offset, offset + FRAME), RATE, 1, FRAME));
          playsUntil = Math.max(playsUntil, Date.now()) + 10;
          played += FRAME / RATE;
        }
        rest = merged.slice(offset);
      }
      await reading;
      while (!cleared() && !broken && Date.now() < playsUntil) await new Promise((r) => setTimeout(r, 20));
      await me
        .performRpc({
          destinationIdentity: agentIdentity,
          method: "lk.playback_finished",
          payload: JSON.stringify({ playback_position: played, interrupted: cleared() || broken }),
        })
        .catch(() => {});
    })();
  });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(videoTimer);
    await avatar.disconnect().catch(() => {});
  };
  if (opts.leaveAfterSec) {
    setTimeout(() => {
      logger.info({ afterSec: opts.leaveAfterSec }, "fake avatar leaving the call");
      void close();
    }, opts.leaveAfterSec * 1000);
  }
  logger.info({ identity: FAKE_AVATAR_IDENTITY }, "fake avatar joined");
  return { identity: FAKE_AVATAR_IDENTITY, close };
}
