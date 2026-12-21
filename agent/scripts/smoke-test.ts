/**
 * End-to-end voice smoke test. Acts as a candidate over real WebRTC:
 *   1. gets a token from the running web app (POST /api/token), joins the room
 *   2. waits for the interviewer's greeting
 *   3. "speaks" a recorded self-introduction (raw PCM, 16 kHz mono s16le)
 *   4. measures: candidate stops -> interviewer audio starts
 *   5. interrupts the interviewer mid-reply and measures how fast it stops and replies
 *
 * Usage (web app + agent must be running):
 *   node scripts/smoke-test.ts --intro path/intro.pcm --interrupt path/interrupt.pcm [--url http://localhost:3000]
 */
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  ParticipantKind,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  VideoStream,
} from "@livekit/rtc-node";
import type { RemoteParticipant, RemoteTrack } from "@livekit/rtc-node";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    intro: { type: "string" },
    interrupt: { type: "string" },
    url: { type: "string", default: "http://localhost:3000" },
  },
});
if (!args.intro || !args.interrupt) {
  console.error("Missing --intro and --interrupt PCM files (16 kHz mono s16le).");
  process.exit(2);
}

const RATE = 16000;
const FRAME = 320; // 20 ms
const SPEECH_RMS = 400; // interviewer audio above this counts as speech
const SILENCE_END_MS = 800; // this much quiet ends an interviewer utterance

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

function pcmChunks(path: string): Int16Array[] {
  const buf = readFileSync(path);
  const all = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
  const chunks: Int16Array[] = [];
  for (let i = 0; i < all.length; i += FRAME) {
    const c = new Int16Array(FRAME);
    c.set(all.subarray(i, i + FRAME));
    chunks.push(c);
  }
  return chunks;
}

// ---- Interviewer speech detector -------------------------------------------------------
type SpeechEvent = { type: "start" | "end"; t: number };
const speech: SpeechEvent[] = [];
let interviewerSpeaking = false;
let lastLoud = 0;

async function watchInterviewer(track: RemoteTrack) {
  const stream = new AudioStream(track, { sampleRate: RATE, numChannels: 1 });
  for await (const frame of stream) {
    let sum = 0;
    for (let i = 0; i < frame.data.length; i++) sum += frame.data[i]! * frame.data[i]!;
    const rms = Math.sqrt(sum / frame.data.length);
    const t = now();
    if (rms > SPEECH_RMS) {
      lastLoud = t;
      if (!interviewerSpeaking) {
        interviewerSpeaking = true;
        speech.push({ type: "start", t });
      }
    } else if (interviewerSpeaking && t - lastLoud > SILENCE_END_MS) {
      interviewerSpeaking = false;
      speech.push({ type: "end", t: lastLoud });
    }
  }
}

async function waitFor(type: SpeechEvent["type"], after: number, timeoutMs: number): Promise<SpeechEvent | null> {
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    const ev = speech.find((e) => e.type === type && e.t >= after);
    if (ev) return ev;
    await sleep(10);
  }
  return null;
}

// ---- Candidate microphone ---------------------------------------------------------------
const source = new AudioSource(RATE, 1, 100);
let queue: Int16Array[] = [];
let drained: (() => void) | null = null;
let running = true;

async function micPump() {
  const silence = new Int16Array(FRAME);
  let next = now();
  while (running) {
    const chunk = queue.shift() ?? silence;
    await source.captureFrame(new AudioFrame(chunk, RATE, 1, FRAME));
    if (queue.length === 0 && drained) {
      const done = drained;
      drained = null;
      done();
    }
    next += 20;
    const wait = next - now();
    if (wait > 0) await sleep(wait);
  }
}

/**
 * Plays the clip in real time. Resolves with the moment the last speech frame leaves the
 * source (capture time + what is still buffered). waitForPlayout() can't be used here: the
 * pump keeps feeding silence like an open mic, so the queue never empties.
 */
async function say(chunks: Int16Array[]): Promise<number> {
  await new Promise<void>((resolve) => {
    drained = resolve;
    queue = [...chunks];
  });
  return now() + source.queuedDuration;
}

// ---- Run -----------------------------------------------------------------------------------
const result: Record<string, number | string | null> = {};
const marks: { label: string; t: number }[] = [];

const tokenRes = await fetch(`${args.url}/api/token`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: "Priya Sharma", targetRole: "Senior Backend Engineer" }),
});
if (!tokenRes.ok) throw new Error(`token route returned ${tokenRes.status}: ${await tokenRes.text()}`);
const details = (await tokenRes.json()) as { serverUrl: string; participantToken: string; roomName: string };

const room = new Room();
// With an avatar, the interviewer's audio and video come from the avatar participant
// (also kind AGENT); without one, audio comes from the agent itself.
const video = { firstFrameAt: 0, frames: 0, width: 0, height: 0, from: "" };
async function watchVideo(track: RemoteTrack, from: string) {
  video.from = from;
  for await (const ev of new VideoStream(track)) {
    if (!video.frames) video.firstFrameAt = now();
    video.frames++;
    video.width = ev.frame.width;
    video.height = ev.frame.height;
  }
}
let audioFrom = "";
room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub: unknown, participant: RemoteParticipant) => {
  if (participant.kind !== ParticipantKind.AGENT) return;
  if (track.kind === TrackKind.KIND_AUDIO) {
    audioFrom = participant.identity;
    void watchInterviewer(track);
  } else if (track.kind === TrackKind.KIND_VIDEO) {
    void watchVideo(track, participant.identity);
  }
});
// Transcript updates for one utterance arrive as several streams sharing lk.segment_id;
// keep the latest text per segment (same merge the browser hook does).
const segments = new Map<string, string>();
room.registerTextStreamHandler("lk.transcription", async (reader, info) => {
  const text = (await reader.readAll().catch(() => "")).trim(); // ends early if we disconnect
  const segment = reader.info.attributes?.["lk.segment_id"] ?? reader.info.streamId;
  const who = info.identity.startsWith("candidate-") ? "candidate" : "interviewer";
  if (text) segments.set(segment, `${who}: ${text}`);
});

const tJoin = now();
await room.connect(details.serverUrl, details.participantToken, { autoSubscribe: true, dynacast: false });
const track = LocalAudioTrack.createAudioTrack("mic", source);
const opts = new TrackPublishOptions();
opts.source = TrackSource.SOURCE_MICROPHONE;
await room.localParticipant!.publishTrack(track, opts);
void micPump();
console.log(`joined ${details.roomName}`);

try {
  // 1. Greeting
  const greet = await waitFor("start", tJoin, 60000);
  result.joinToGreetingMs = greet ? Math.round(greet.t - tJoin) : null;
  if (!greet) throw new Error("interviewer never spoke");
  const greetEnd = await waitFor("end", greet.t, 30000);
  await sleep(500);

  // 2. Candidate self-introduction -> reply latency
  const introEnd = await say(pcmChunks(args.intro));
  marks.push({ label: "candidate intro ended", t: introEnd });
  const reply = await waitFor("start", introEnd, 30000);
  result.replyLatencyMs = reply ? Math.round(reply.t - introEnd) : null;
  result.greetingDurationMs = greetEnd ? Math.round(greetEnd.t - greet.t) : null;

  // 3. Barge-in 800 ms into the reply
  if (reply) {
    await sleep(Math.max(0, reply.t + 800 - now()));
    const tInterrupt = now();
    marks.push({ label: "candidate interrupt started", t: tInterrupt });
    const interruptEndP = say(pcmChunks(args.interrupt));
    const stopped = await waitFor("end", tInterrupt, 8000);
    result.interruptStopMs = stopped ? Math.round(stopped.t - tInterrupt) : null;
    const interruptEnd = await interruptEndP;
    marks.push({ label: "candidate interrupt ended", t: interruptEnd });
    const answer = await waitFor("start", interruptEnd, 30000);
    result.replyAfterInterruptMs = answer ? Math.round(answer.t - interruptEnd) : null;
    if (answer) await waitFor("end", answer.t, 30000);
  }
} finally {
  await sleep(1500);
  running = false;
  result.interviewerAudioFrom = audioFrom || null;
  result.avatarVideo = video.frames
    ? `${video.width}x${video.height}, ${video.frames} frames, first at ${((video.firstFrameAt - tJoin) / 1000).toFixed(1)} s, from ${video.from}`
    : null;
  console.log(JSON.stringify(result, null, 2));
  const timeline = [
    ...speech.map((e) => ({ label: `interviewer speech ${e.type}`, t: e.t })),
    ...marks,
  ].sort((a, b) => a.t - b.t);
  console.log("--- timeline (s since join)");
  for (const m of timeline) console.log(`${((m.t - tJoin) / 1000).toFixed(2).padStart(7)}  ${m.label}`);
  console.log("--- transcript\n" + [...segments.values()].join("\n"));
  await room.disconnect();
  process.exit(0);
}
