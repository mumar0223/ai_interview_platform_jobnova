/**
 * Turn-taking test for hesitant speakers. Joins as a candidate, waits for the greeting, then
 * plays an answer that contains long thinking pauses and clicks Done. The interviewer must never
 * start talking before Done, and should reply quickly after it.
 *
 *   node scripts/turn-test.ts --audio hesitant.pcm [--noise 0] [--pause-ms 0] [--url http://localhost:3000]
 *
 * --noise adds a constant background hiss at that RMS level during the whole call.
 * --pause-ms waits that long in silence after the answer before clicking Done.
 */
import { AudioStream, ParticipantKind, type RemoteParticipant, type RemoteTrack, Room, RoomEvent, TrackKind } from "@livekit/rtc-node";
import { parseArgs } from "node:util";
import { CandidateMic, FRAME, RATE, pcmFrames } from "./candidate.ts";

const { values: args } = parseArgs({
  options: {
    audio: { type: "string" },
    noise: { type: "string", default: "0" },
    "pause-ms": { type: "string", default: "0" },
    url: { type: "string", default: "http://localhost:3000" },
  },
});
if (!args.audio) {
  console.error("Missing --audio (16 kHz mono s16le PCM).");
  process.exit(2);
}
const NOISE_RMS = Number(args.noise);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = performance.now();
const ts = () => ((performance.now() - t0) / 1000).toFixed(1).padStart(6) + "s";
const clip = pcmFrames(args.audio);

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
const mic = new CandidateMic(room, {
  mix: (own) => {
    const out = own ? own.slice() : new Int16Array(FRAME);
    if (NOISE_RMS > 0) {
      for (let i = 0; i < out.length; i++) out[i] = Math.max(-32768, Math.min(32767, out[i]! + Math.round((Math.random() * 2 - 1) * NOISE_RMS * 1.7)));
    }
    return out;
  },
});
room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _p: unknown, p: RemoteParticipant) => {
  if (p.kind === ParticipantKind.AGENT && track.kind === TrackKind.KIND_AUDIO) void watch(track);
});
room.registerTextStreamHandler("lk.transcription", async (reader, info) => {
  const text = (await reader.readAll().catch(() => "")).trim(); // ends early if we disconnect
  const id = reader.info.attributes?.["lk.segment_id"] ?? reader.info.streamId;
  if (text) transcript.set(id, `${ts()} ${info.identity.startsWith("candidate-") ? "CANDIDATE" : "interviewer"}: ${text}`);
});
await room.connect(details.serverUrl, details.participantToken, { autoSubscribe: true, dynacast: false });
await mic.start();

try {
  // Greeting: wait for the candidate's turn.
  const until = performance.now() + 45000;
  while (mic.turn?.owner !== "candidate" && performance.now() < until) await sleep(100);
  await sleep(800);

  console.log(`${ts()}  candidate starts hesitant answer (${(clip.length * 0.02).toFixed(1)} s)`);
  const before = bursts.length;
  const answerStart = performance.now();
  await mic.sayAndWait(clip);
  await sleep(Number(args["pause-ms"]) + 300);
  const doneAt = performance.now();
  console.log(`${ts()}  candidate clicked Done -> ${await mic.done()}`);

  const reply = await (async () => {
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      const b = bursts.slice(before).find((x) => x.start >= doneAt);
      if (b) return b;
      await sleep(50);
    }
    return null;
  })();
  await sleep(6000);

  const early = bursts.slice(before).filter((b) => b.start >= answerStart && b.start < doneAt);
  console.log("\n--- result");
  console.log(`interviewer started talking before Done: ${early.length} time(s)${early.length ? " at " + early.map((b) => ((b.start - answerStart) / 1000).toFixed(1) + "s").join(", ") + " into the answer" : ""}`);
  console.log(`reply after Done: ${reply ? Math.round(reply.start - doneAt) + " ms" : "none within 15 s"}`);
  console.log(`audio sent for Gemini: ${[...mic.sentSeconds].map(([seq, s]) => `turn ${seq} ${s.toFixed(1)} s`).join(", ") || "-"}`);
} finally {
  mic.stop();
  console.log("\n--- transcript");
  console.log([...transcript.values()].join("\n"));
  await room.disconnect();
  process.exit(0);
}
