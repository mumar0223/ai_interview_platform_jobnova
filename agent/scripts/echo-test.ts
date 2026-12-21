/**
 * Echo and barge-in test. Joins as a candidate whose "speakers" leak: everything the interviewer
 * says is fed back into the candidate's mic, quieter and delayed, like laptop speakers.
 *
 *   node scripts/echo-test.ts --intro intro.pcm [--echo-db -18] [--delay 250] [--url http://localhost:3000]
 *
 * Checks:
 *   1. Echo alone never interrupts the interviewer and never becomes a candidate answer.
 *   2. After the greeting, the candidate answers and clicks Done: the reply should start quickly.
 *   3. While the interviewer talks, the candidate cuts in at normal volume ("wait, wait"): the
 *      interviewer should stop within about half a second.
 */
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  type Participant,
  ParticipantKind,
  type RemoteParticipant,
  type RemoteTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
} from "@livekit/rtc-node";
import { BargeInDetector } from "@jobnova/shared";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    intro: { type: "string" },
    "echo-db": { type: "string", default: "-18" },
    delay: { type: "string", default: "250" },
    url: { type: "string", default: "http://localhost:3000" },
  },
});
if (!args.intro) {
  console.error("Missing --intro (16 kHz mono s16le PCM).");
  process.exit(2);
}
const RATE = 16000;
const FRAME = 320; // 20 ms
const ECHO_GAIN = 10 ** (Number(args["echo-db"]) / 20);
const ECHO_DELAY_FRAMES = Math.round(Number(args.delay) / 20);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = performance.now();
const ts = () => `${((performance.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
const log = (msg: string) => console.log(`${ts()}  ${msg}`);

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

// ---- Candidate mic = own speech (queue) + echo of the interviewer ----------------------------
const mic = new AudioSource(RATE, 1, 100);
let speechQueue: Int16Array[] = [];
const echoQueue: Int16Array[] = Array.from({ length: ECHO_DELAY_FRAMES }, () => new Int16Array(FRAME));
let echoBuffer = new Int16Array(0);
let running = true;
let farDb = -120;
const dbOf = (samples: Int16Array) => {
  let s = 0;
  for (let i = 0; i < samples.length; i++) s += samples[i]! * samples[i]!;
  const rms = Math.sqrt(s / samples.length) / 32768;
  return rms > 0 ? 20 * Math.log10(rms) : -120;
};
// The same detector the browser runs, on the same two signals (mic and interviewer audio).
const detector = new BargeInDetector();
const bargeIns: number[] = [];
async function pump() {
  let next = performance.now();
  while (running) {
    const own = speechQueue.shift();
    const echo = echoQueue.shift() ?? new Int16Array(FRAME);
    const out = new Int16Array(FRAME);
    for (let i = 0; i < FRAME; i++) out[i] = Math.max(-32768, Math.min(32767, (own?.[i] ?? 0) + echo[i]!));
    const listening = turnOwner === "interviewer" && interviewerTalking;
    if (detector.push(Date.now(), dbOf(out), farDb, 20, listening) && agentIdentity) {
      bargeIns.push(performance.now());
      void room.localParticipant!.performRpc({ destinationIdentity: agentIdentity, method: "interview.bargeIn", payload: "" }).catch(() => {});
    }
    await mic.captureFrame(new AudioFrame(out, RATE, 1, FRAME));
    next += 20;
    const wait = next - performance.now();
    if (wait > 0) await sleep(wait);
  }
}

// ---- Interviewer audio: detect speech, and feed it back as echo ------------------------------
let interviewerTalking = false;
let lastLoud = 0;
const bursts: { start: number; end: number | null }[] = [];
async function listen(track: RemoteTrack) {
  for await (const f of new AudioStream(track, { sampleRate: RATE, numChannels: 1 })) {
    // Echo: attenuated copy, re-framed to 20 ms.
    const scaled = new Int16Array(f.data.length);
    for (let i = 0; i < f.data.length; i++) scaled[i] = Math.round(f.data[i]! * ECHO_GAIN);
    const merged = new Int16Array(echoBuffer.length + scaled.length);
    merged.set(echoBuffer);
    merged.set(scaled, echoBuffer.length);
    let offset = 0;
    while (merged.length - offset >= FRAME) {
      echoQueue.push(merged.slice(offset, offset + FRAME));
      offset += FRAME;
    }
    echoBuffer = merged.slice(offset);

    let s = 0;
    for (let i = 0; i < f.data.length; i++) s += f.data[i]! * f.data[i]!;
    farDb = dbOf(f.data);
    const now = performance.now();
    if (Math.sqrt(s / f.data.length) > 400) {
      lastLoud = now;
      if (!interviewerTalking) {
        interviewerTalking = true;
        bursts.push({ start: now, end: null });
      }
    } else if (interviewerTalking && now - lastLoud > 700) {
      interviewerTalking = false;
      bursts.at(-1)!.end = lastLoud;
    }
  }
}

// ---- Run -------------------------------------------------------------------------------------
const segments = new Map<string, string>();
const turns: string[] = [];
let turnOwner = "interviewer";
let agentIdentity = "";
const res = await fetch(`${args.url}/api/token`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: "Priya Sharma", targetRole: "Senior Backend Engineer", pace: "standard" }),
});
if (!res.ok) throw new Error(`token route returned ${res.status}`);
const details = (await res.json()) as { serverUrl: string; participantToken: string };
const room = new Room();
room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _p: unknown, p: RemoteParticipant) => {
  if (p.kind === ParticipantKind.AGENT && track.kind === TrackKind.KIND_AUDIO) void listen(track);
});
room.on(RoomEvent.ParticipantAttributesChanged, (_c: Record<string, string>, p: Participant) => {
  const raw = p.attributes["interview.turn"];
  if (p.attributes["interview.stage"]) agentIdentity = p.identity;
  if (!raw) return;
  const turn = JSON.parse(raw) as { owner: string; seconds: number | null; seq: number };
  if (turn.owner !== turnOwner) {
    turnOwner = turn.owner;
    turns.push(`${ts()} floor -> ${turn.owner}${turn.owner === "candidate" ? ` (${turn.seconds ?? "no limit"} s)` : ""}`);
  }
});
room.registerTextStreamHandler("lk.transcription", async (reader, info) => {
  const text = (await reader.readAll().catch(() => "")).trim();
  const id = reader.info.attributes?.["lk.segment_id"] ?? reader.info.streamId;
  if (text) segments.set(id, `${ts()} ${info.identity.startsWith("candidate-") ? "CANDIDATE" : "interviewer"}: ${text}`);
});
await room.connect(details.serverUrl, details.participantToken, { autoSubscribe: true, dynacast: false });
const track = LocalAudioTrack.createAudioTrack("mic", mic);
const opts = new TrackPublishOptions();
opts.source = TrackSource.SOURCE_MICROPHONE;
await room.localParticipant!.publishTrack(track, opts);
void pump();
log(`joined; echo ${args["echo-db"]} dB, ${args.delay} ms delay`);

const waitFor = async (cond: () => boolean, ms: number) => {
  const end = performance.now() + ms;
  while (!cond() && performance.now() < end) await sleep(50);
  return cond();
};

const results: string[] = [];
try {
  // 1. Greeting with echo only.
  await waitFor(() => bursts.length > 0, 45000);
  log("greeting started (echo is feeding back)");
  await waitFor(() => turnOwner === "candidate", 30000);
  const greeting = bursts[0]!;
  log(`floor handed to candidate; greeting lasted ${(((greeting.end ?? performance.now()) - greeting.start) / 1000).toFixed(1)} s`);

  // 2. Candidate answers, then clicks Done.
  await sleep(700);
  log("candidate: answers");
  speechQueue = [...speech];
  while (speechQueue.length) await sleep(20);
  await sleep(400);
  const doneAt = performance.now();
  const beforeReply = bursts.length;
  const rpc = await room.localParticipant!.performRpc({ destinationIdentity: agentIdentity, method: "interview.done", payload: "" }).catch((e: unknown) => `error: ${String(e)}`);
  log(`candidate: clicked Done -> ${rpc}`);
  const replied = await waitFor(() => bursts.length > beforeReply, 15000);
  results.push(`reply after Done: ${replied ? Math.round(bursts[beforeReply]!.start - doneAt) + " ms" : "none within 15 s"}`);

  // 3. Barge-in 1.5 s into the reply.
  await sleep(1500);
  if (interviewerTalking) {
    const cutAt = performance.now();
    log("candidate: barges in at normal volume");
    speechQueue = speech.slice(0, 100); // 2 s
    const stopped = await waitFor(() => !interviewerTalking, 4000);
    const stopMs = Math.round((bursts.at(-1)?.end ?? performance.now()) - cutAt);
    results.push(`barge-in: ${stopped ? `interviewer stopped ${stopMs} ms after the candidate started` : "interviewer kept talking"}`);
    while (speechQueue.length) await sleep(20);
  } else {
    results.push("barge-in: skipped (the reply was too short to interrupt)");
  }

  // Let the conversation continue a bit with echo only.
  await sleep(20000);
} finally {
  running = false;
  const candidateLines = [...segments.values()].filter((l) => l.includes("CANDIDATE"));
  console.log("\n--- result");
  for (const r of results) console.log(r);
  console.log(`candidate transcript lines: ${candidateLines.length} (the candidate spoke twice; more means echo got through)`);
  console.log(`barge-ins sent: ${bargeIns.length} at ${bargeIns.map((t) => ((t - t0) / 1000).toFixed(1) + "s").join(", ") || "-"}; learned echo coupling ${detector.coupling.toFixed(0)} dB`);
  console.log("\n--- floor");
  console.log(turns.join("\n"));
  console.log("\n--- interviewer speech bursts");
  console.log(bursts.map((b) => `${((b.start - t0) / 1000).toFixed(1)}s-${b.end ? ((b.end - t0) / 1000).toFixed(1) : "…"}s`).join("  "));
  console.log("\n--- transcript");
  console.log([...segments.values()].join("\n"));
  await room.disconnect();
  process.exit(0);
}
