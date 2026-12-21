/**
 * End-to-end voice smoke test. Acts as a candidate over real WebRTC, sending audio the way the
 * browser does (candidate.ts):
 *   1. gets a token from the running web app (POST /api/token), joins the room
 *   2. waits for the interviewer's greeting
 *   3. "speaks" a recorded self-introduction (raw PCM, 16 kHz mono s16le), then clicks Done
 *   4. measures: Done -> interviewer audio starts
 *   5. cuts in on the reply (as the browser does when it hears a voice spike) and measures how
 *      fast the interviewer stops, then says the interrupt clip, clicks Done, and measures the reply
 *
 * Usage (web app + agent must be running):
 *   node scripts/smoke-test.ts --intro path/intro.pcm --interrupt path/interrupt.pcm [--url http://localhost:3000]
 */
import { AudioStream, ParticipantKind, Room, RoomEvent, TrackKind, VideoStream } from "@livekit/rtc-node";
import type { RemoteParticipant, RemoteTrack } from "@livekit/rtc-node";
import { parseArgs } from "node:util";
import { CandidateMic, RATE, pcmFrames } from "./candidate.ts";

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

const SPEECH_RMS = 400; // interviewer audio above this counts as speech
const SILENCE_END_MS = 800; // this much quiet ends an interviewer utterance

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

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
const mic = new CandidateMic(room);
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
await mic.start();
console.log(`joined ${details.roomName}`);

const waitForTurn = async (owner: "candidate" | "interviewer", timeoutMs: number) => {
  const deadline = now() + timeoutMs;
  while (mic.turn?.owner !== owner && now() < deadline) await sleep(20);
  return mic.turn?.owner === owner;
};

try {
  // 1. Greeting
  const greet = await waitFor("start", tJoin, 60000);
  result.joinToGreetingMs = greet ? Math.round(greet.t - tJoin) : null;
  if (!greet) throw new Error("interviewer never spoke");
  await waitForTurn("candidate", 45000);
  const greetEnd = speech.find((e) => e.type === "end" && e.t >= greet.t);
  result.greetingDurationMs = greetEnd ? Math.round(greetEnd.t - greet.t) : null;
  await sleep(500);

  // 2. Candidate self-introduction, Done -> reply latency
  await mic.sayAndWait(pcmFrames(args.intro));
  await sleep(300);
  const doneAt = now();
  marks.push({ label: `candidate clicked Done (${await mic.done()})`, t: doneAt });
  const reply = await waitFor("start", doneAt, 30000);
  result.replyAfterDoneMs = reply ? Math.round(reply.t - doneAt) : null;

  // 3. Cut in 800 ms into the reply
  if (reply) {
    await sleep(Math.max(0, reply.t + 800 - now()));
    const tInterrupt = now();
    marks.push({ label: "candidate cuts in", t: tInterrupt });
    mic.say(pcmFrames(args.interrupt));
    // The browser needs ~200 ms of a voice spike to call it a cut-in.
    await sleep(250);
    result.bargeIn = await mic.bargeIn();
    const stopped = await waitFor("end", tInterrupt, 8000);
    result.interruptStopMs = stopped ? Math.round(stopped.t - tInterrupt) : null;
    while (mic.queued) await sleep(20);
    await sleep(300);
    const tDone = now();
    marks.push({ label: `candidate clicked Done after the cut-in (${await mic.done()})`, t: tDone });
    const answer = await waitFor("start", tDone, 30000);
    result.replyAfterInterruptMs = answer ? Math.round(answer.t - tDone) : null;
    if (answer) await waitFor("end", answer.t, 30000);
  }
} finally {
  await sleep(1500);
  mic.stop();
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
