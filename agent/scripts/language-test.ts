/**
 * One short call per interview language: prints the interviewer's greeting, then answers in
 * English and prints the reply. In a non-English interview the interviewer should stay in that
 * language and ask the candidate to repeat in it.
 *
 *   node scripts/language-test.ts --intro intro.pcm [--langs hi,es] [--url http://localhost:3000]
 */
import {
  AudioFrame,
  AudioSource,
  LocalAudioTrack,
  type Participant,
  Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
} from "@livekit/rtc-node";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    intro: { type: "string" },
    langs: { type: "string", default: "en,hi,es,fr,de,pt,ja" },
    url: { type: "string", default: "http://localhost:3000" },
  },
});
if (!args.intro) {
  console.error("Missing --intro (16 kHz mono s16le PCM).");
  process.exit(2);
}
const RATE = 16000;
const FRAME = 320;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const speech = (() => {
  const buf = readFileSync(args.intro);
  const all = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
  const chunks: Int16Array[] = [];
  for (let i = 0; i < all.length; i += FRAME) {
    const c = new Int16Array(FRAME);
    c.set(all.subarray(i, i + FRAME));
    chunks.push(c);
  }
  return chunks;
})();

async function call(language: string): Promise<string[]> {
  const res = await fetch(`${args.url}/api/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Priya Sharma", targetRole: "Backend Engineer", pace: "standard", language }),
  });
  if (!res.ok) return [`token route returned ${res.status}`];
  const details = (await res.json()) as { serverUrl: string; participantToken: string };
  const room = new Room();
  const lines = new Map<string, string>();
  let owner = "interviewer";
  room.on(RoomEvent.ParticipantAttributesChanged, (_c: Record<string, string>, p: Participant) => {
    const raw = p.attributes["interview.turn"];
    if (raw) owner = (JSON.parse(raw) as { owner: string }).owner;
  });
  room.registerTextStreamHandler("lk.transcription", async (reader, info) => {
    const text = (await reader.readAll().catch(() => "")).trim();
    const id = reader.info.attributes?.["lk.segment_id"] ?? reader.info.streamId;
    if (text) lines.set(id, `${info.identity.startsWith("candidate-") ? "  candidate" : "interviewer"}: ${text}`);
  });
  await room.connect(details.serverUrl, details.participantToken, { autoSubscribe: true, dynacast: false });
  const mic = new AudioSource(RATE, 1, 100);
  const track = LocalAudioTrack.createAudioTrack("mic", mic);
  const opts = new TrackPublishOptions();
  opts.source = TrackSource.SOURCE_MICROPHONE;
  await room.localParticipant!.publishTrack(track, opts);
  let queue: Int16Array[] = [];
  let running = true;
  void (async () => {
    let next = performance.now();
    while (running) {
      await mic.captureFrame(new AudioFrame(queue.shift() ?? new Int16Array(FRAME), RATE, 1, FRAME));
      next += 20;
      const wait = next - performance.now();
      if (wait > 0) await sleep(wait);
    }
  })();

  const waitFor = async (cond: () => boolean, ms: number) => {
    const end = performance.now() + ms;
    while (!cond() && performance.now() < end) await sleep(100);
  };
  try {
    await waitFor(() => owner === "candidate" && lines.size > 0, 60000);
    await sleep(800);
    queue = [...speech];
    while (queue.length) await sleep(50);
    await sleep(500);
    await waitFor(() => owner === "interviewer", 15000);
    await waitFor(() => owner === "candidate", 25000);
    await sleep(1500);
  } finally {
    running = false;
    await room.disconnect();
  }
  return [...lines.values()];
}

for (const language of args.langs.split(",")) {
  console.log(`\n=== ${language}`);
  for (const line of await call(language)) console.log(line);
  await sleep(3000);
}
process.exit(0);
