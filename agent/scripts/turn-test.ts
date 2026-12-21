/**
 * Turn-taking test for hesitant speakers. Joins as a candidate, waits for the greeting, then
 * plays an answer that contains long thinking pauses. Reports how often the interviewer
 * started talking before the answer was over (bad), and how fast it replied after (good).
 *
 *   node scripts/turn-test.ts --audio hesitant.pcm [--noise 0] [--url http://localhost:3000]
 *
 * --noise adds a constant background hiss at that RMS level during the whole call.
 */
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  ParticipantKind,
  type RemoteParticipant,
  type RemoteTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
} from "@livekit/rtc-node";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    audio: { type: "string" },
    noise: { type: "string", default: "0" },
    url: { type: "string", default: "http://localhost:3000" },
  },
});
if (!args.audio) {
  console.error("Missing --audio (16 kHz mono s16le PCM).");
  process.exit(2);
}
const RATE = 16000;
const FRAME = 320;
const NOISE_RMS = Number(args.noise);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = performance.now();
const ts = () => ((performance.now() - t0) / 1000).toFixed(1).padStart(6) + "s";

const clip = (() => {
  const buf = readFileSync(args.audio);
  const all = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
  const chunks: Int16Array[] = [];
  for (let i = 0; i < all.length; i += FRAME) {
    const c = new Int16Array(FRAME);
    c.set(all.subarray(i, i + FRAME));
    chunks.push(c);
  }
  return chunks;
})();

// ---- mic pump: queued speech or silence, plus optional hiss ----------------------------------
const mic = new AudioSource(RATE, 1, 100);
let queue: Int16Array[] = [];
let running = true;
async function pump() {
  let next = performance.now();
  while (running) {
    const chunk = queue.shift() ?? new Int16Array(FRAME);
    if (NOISE_RMS > 0) {
      for (let i = 0; i < chunk.length; i++) {
        chunk[i] = Math.max(-32768, Math.min(32767, chunk[i]! + Math.round((Math.random() * 2 - 1) * NOISE_RMS * 1.7)));
      }
    }
    await mic.captureFrame(new AudioFrame(chunk, RATE, 1, FRAME));
    next += 20;
    const wait = next - performance.now();
    if (wait > 0) await sleep(wait);
  }
}

// ---- interviewer speech detection ------------------------------------------------------------
type Burst = { start: number; end: number | null };
const bursts: Burst[] = [];
let lastLoud = 0;
async function watch(track: RemoteTrack) {
  for await (const f of new AudioStream(track, { sampleRate: RATE, numChannels: 1 })) {
    let s = 0;
    for (let i = 0; i < f.data.length; i++) s += f.data[i]! * f.data[i]!;
    const now = performance.now();
    if (Math.sqrt(s / f.data.length) > 400) {
      lastLoud = now;
      const cur = bursts.at(-1);
      if (!cur || cur.end !== null) bursts.push({ start: now, end: null });
    } else {
      const cur = bursts.at(-1);
      if (cur && cur.end === null && now - lastLoud > 800) cur.end = lastLoud;
    }
  }
}
const speakingNow = () => bursts.at(-1)?.end === null;

// ---- run -------------------------------------------------------------------------------------
const transcript = new Map<string, string>();
const res = await fetch(`${args.url}/api/token`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: "Priya Sharma", targetRole: "Senior Backend Engineer", pace: "standard" }),
});
if (!res.ok) throw new Error(`token route returned ${res.status}`);
const details = (await res.json()) as { serverUrl: string; participantToken: string };
const room = new Room();
room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _p: unknown, p: RemoteParticipant) => {
  if (p.kind === ParticipantKind.AGENT && track.kind === TrackKind.KIND_AUDIO) void watch(track);
});
room.registerTextStreamHandler("lk.transcription", async (reader, info) => {
  const text = (await reader.readAll().catch(() => "")).trim(); // ends early if we disconnect
  const id = reader.info.attributes?.["lk.segment_id"] ?? reader.info.streamId;
  if (text) transcript.set(id, `${ts()} ${info.identity.startsWith("candidate-") ? "CANDIDATE" : "interviewer"}: ${text}`);
});
await room.connect(details.serverUrl, details.participantToken, { autoSubscribe: true, dynacast: false });
const track = LocalAudioTrack.createAudioTrack("mic", mic);
const opts = new TrackPublishOptions();
opts.source = TrackSource.SOURCE_MICROPHONE;
await room.localParticipant!.publishTrack(track, opts);
void pump();

try {
  // Greeting: wait until it starts and ends.
  const until = performance.now() + 45000;
  while (!bursts.length && performance.now() < until) await sleep(100);
  while ((speakingNow() || performance.now() - lastLoud < 1200) && performance.now() < until) await sleep(100);
  await sleep(800);

  console.log(`${ts()}  candidate starts hesitant answer (${(clip.length * 0.02).toFixed(1)} s)`);
  const before = bursts.length;
  const answerStart = performance.now();
  queue = [...clip];
  while (queue.length) await sleep(20);
  const answerEnd = performance.now() + mic.queuedDuration;
  console.log(`${ts()}  candidate finished`);

  const reply = await (async () => {
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      const b = bursts.slice(before).find((x) => x.start >= answerEnd);
      if (b) return b;
      await sleep(50);
    }
    return null;
  })();
  await sleep(6000);

  const cutOffs = bursts.slice(before).filter((b) => b.start >= answerStart && b.start < answerEnd);
  console.log("\n--- result");
  console.log(`interviewer started talking mid-answer: ${cutOffs.length} time(s)${cutOffs.length ? " at " + cutOffs.map((b) => ((b.start - answerStart) / 1000).toFixed(1) + "s").join(", ") + " into the answer" : ""}`);
  console.log(`reply after the answer ended: ${reply ? Math.round(reply.start - answerEnd) + " ms" : "none within 15 s"}`);
} finally {
  running = false;
  console.log("\n--- transcript");
  console.log([...transcript.values()].join("\n"));
  await room.disconnect();
  process.exit(0);
}
