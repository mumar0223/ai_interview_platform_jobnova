/**
 * Full-interview test with a scripted candidate over real WebRTC. Run the agent with
 * INTERVIEW_PACE=test (short stages) and the web app, then:
 *   node scripts/flow-test.ts --intro intro.pcm [--url http://localhost:3000]
 *
 * Script:
 *   intro      say a self-introduction (the interviewer should finish the stage itself)
 *   Round 1    talk non-stop past the deadline (the interviewer must cut in)
 *   Round 2    stay silent (the timer moves on without a cut-in)
 *   Round 3    share a "screen" showing buggy code, submit it for review, then submit a fix
 *   wrap-up    wait for the interview to end
 */
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  LocalVideoTrack,
  type Participant,
  ParticipantKind,
  type RemoteParticipant,
  type RemoteTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  VideoBufferType,
  VideoFrame,
  VideoSource,
} from "@livekit/rtc-node";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import sharp from "sharp";

const { values: args } = parseArgs({
  options: { intro: { type: "string" }, url: { type: "string", default: "http://localhost:3000" } },
});
if (!args.intro) {
  console.error("Missing --intro (16 kHz mono s16le PCM).");
  process.exit(2);
}

const RATE = 16000;
const FRAME = 320;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = performance.now();
const ts = () => `${((performance.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
const log = (msg: string) => console.log(`${ts()}  ${msg}`);

function pcmChunks(path: string, repeat = 1): Int16Array[] {
  const buf = readFileSync(path);
  const one = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
  const chunks: Int16Array[] = [];
  for (let r = 0; r < repeat; r++) {
    for (let i = 0; i < one.length; i += FRAME) {
      const c = new Int16Array(FRAME);
      c.set(one.subarray(i, i + FRAME));
      chunks.push(c);
    }
  }
  return chunks;
}

// ---- Candidate mic: real-time pump that plays queued speech, else silence ------------------
const mic = new AudioSource(RATE, 1, 100);
let queue: Int16Array[] = [];
let candidateSpeaking = false;
let running = true;
async function micPump() {
  const silence = new Int16Array(FRAME);
  let next = performance.now();
  while (running) {
    const chunk = queue.shift();
    candidateSpeaking = chunk !== undefined;
    await mic.captureFrame(new AudioFrame(chunk ?? silence, RATE, 1, FRAME));
    next += 20;
    const wait = next - performance.now();
    if (wait > 0) await sleep(wait);
  }
}
const say = (chunks: Int16Array[]) => {
  queue = [...chunks];
};
const sayAndWait = async (chunks: Int16Array[]) => {
  say(chunks);
  while (queue.length) await sleep(50);
};

// ---- Interviewer speech detection --------------------------------------------------------
let interviewerSpeaking = false;
let lastLoud = 0;
const overlaps: string[] = [];
async function watchInterviewer(track: RemoteTrack) {
  for await (const frame of new AudioStream(track, { sampleRate: RATE, numChannels: 1 })) {
    let sum = 0;
    for (let i = 0; i < frame.data.length; i++) sum += frame.data[i]! * frame.data[i]!;
    const loud = Math.sqrt(sum / frame.data.length) > 400;
    const now = performance.now();
    if (loud) {
      lastLoud = now;
      if (!interviewerSpeaking) {
        interviewerSpeaking = true;
        if (candidateSpeaking) overlaps.push(`${ts()} interviewer started speaking while the candidate was talking (stage ${stage})`);
      }
    } else if (interviewerSpeaking && now - lastLoud > 800) interviewerSpeaking = false;
  }
}

// ---- Screen share with "buggy" code --------------------------------------------------------
async function makeScreenFrame(): Promise<VideoFrame> {
  const W = 1280;
  const H = 720;
  const lines = [
    "class Solution {",
    "    public int[] twoSum(int[] nums, int target) {",
    "        for (int i = 0; i <= nums.length; i++) {",
    "            for (int j = i; j < nums.length; j++) {",
    "                if (nums[i] + nums[j] == target) return new int[]{i, j};",
    "            }",
    "        }",
    "        return new int[]{};",
    "    }",
    "}",
  ];
  const text = lines
    .map((l, i) => `<text x="40" y="${110 + i * 46}" font-family="Consolas, monospace" font-size="30" fill="#d4d4d4" xml:space="preserve">${l.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</text>`)
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#1e1e1e"/><text x="40" y="55" font-family="Arial" font-size="28" fill="#4ec9b0">LeetCode 1. Two Sum (Java)</text>${text}</svg>`;
  const raw = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer();
  return new VideoFrame(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), W, H, VideoBufferType.RGBA);
}

// ---- Run ---------------------------------------------------------------------------------
let stage = "(none)";
const stageLog: string[] = [];
const segments = new Map<string, string>();

const tokenRes = await fetch(`${args.url}/api/token`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: "Priya Sharma", targetRole: "Senior Backend Engineer", seniority: "senior" }),
});
if (!tokenRes.ok) throw new Error(`token route returned ${tokenRes.status}: ${await tokenRes.text()}`);
const details = (await tokenRes.json()) as { serverUrl: string; participantToken: string; roomName: string };

const room = new Room();
room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub: unknown, p: RemoteParticipant) => {
  if (p.kind === ParticipantKind.AGENT && track.kind === TrackKind.KIND_AUDIO) void watchInterviewer(track);
});
let agentIdentity = "";
let turnOwner = "interviewer";
const turnLog: string[] = [];
let agentLeftAt: number | null = null;
room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
  if (p.identity === agentIdentity) agentLeftAt = performance.now();
});
room.on(RoomEvent.ParticipantAttributesChanged, (_changed: Record<string, string>, p: Participant) => {
  if (p.attributes["interview.stage"]) agentIdentity = p.identity;
  const rawTurn = p.attributes["interview.turn"];
  if (rawTurn) {
    const turn = JSON.parse(rawTurn) as { owner: string; seconds: number | null };
    if (turn.owner !== turnOwner) {
      turnOwner = turn.owner;
      if (turn.owner === "candidate") turnLog.push(`${ts()} candidate's turn (${turn.seconds ?? "no limit"} s, stage ${stage})`);
    }
  }
  const s = p.attributes["interview.stage"];
  if (s && s !== stage) {
    stage = s;
    const msg = `stage -> ${s}${p.attributes["interview.problem"] && s === "coding" ? ` (problem: ${JSON.parse(p.attributes["interview.problem"]).title})` : ""}`;
    stageLog.push(`${ts()} ${msg}`);
    log(msg);
  }
});
room.registerTextStreamHandler("lk.transcription", async (reader, info) => {
  const text = (await reader.readAll().catch(() => "")).trim(); // ends early if we disconnect
  const id = reader.info.attributes?.["lk.segment_id"] ?? reader.info.streamId;
  if (text) segments.set(id, `${ts()} ${info.identity.startsWith("candidate-") ? "CANDIDATE" : "interviewer"}: ${text}`);
});

// ---- Code review (Round 3) -----------------------------------------------------------------
const BUGGY_JAVA = `class Solution {
    public int[] twoSum(int[] nums, int target) {
        for (int i = 0; i <= nums.length; i++) {
            for (int j = i; j < nums.length; j++) {
                if (nums[i] + nums[j] == target) return new int[]{i, j};
            }
        }
        return new int[]{};
    }
}`;
const FIXED_PYTHON = `def two_sum(nums, target):
    seen = {}
    for i, n in enumerate(nums):
        if target - n in seen:
            return [seen[target - n], i]
        seen[n] = i`;
const reviews = new Map<string, { status: string; at: string; raw: string }>();
const reviewLog: string[] = [];
room.registerTextStreamHandler("interview.review", async (reader) => {
  const raw = await reader.readAll().catch(() => "");
  try {
    const update = JSON.parse(raw) as { id: string; status: string };
    reviews.set(update.id, { status: update.status, at: ts(), raw });
    reviewLog.push(`${ts()} ${raw}`);
    log(`review update: ${raw}`);
  } catch {
    // ignore
  }
});
let submitted = 0;
const submitCode = async (code: string) => {
  const id = `sub-${++submitted}`;
  await room.localParticipant!.sendText(code, { topic: "interview.code", attributes: { "interview.submissionId": id } });
  return id;
};
const waitReview = async (id: string, timeoutMs: number) => {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    const s = reviews.get(id)?.status;
    if (s && s !== "reviewing") return s;
    await sleep(100);
  }
  return "timeout";
};

await room.connect(details.serverUrl, details.participantToken, { autoSubscribe: true, dynacast: false });
const micTrack = LocalAudioTrack.createAudioTrack("mic", mic);
const micOpts = new TrackPublishOptions();
micOpts.source = TrackSource.SOURCE_MICROPHONE;
await room.localParticipant!.publishTrack(micTrack, micOpts);
void micPump();
log(`joined ${details.roomName}`);

const waitStage = async (s: string, timeoutMs: number) => {
  const end = performance.now() + timeoutMs;
  while (stage !== s && stage !== "ended" && performance.now() < end) await sleep(100);
  return stage === s;
};
/** Waits for the interviewer to start talking (up to 10 s), then for them to finish. */
const waitQuiet = async (timeoutMs: number) => {
  const end = performance.now() + timeoutMs;
  const startBy = performance.now() + 10000;
  while (!interviewerSpeaking && performance.now() < startBy) await sleep(100);
  while ((interviewerSpeaking || performance.now() - lastLoud < 900) && performance.now() < end) await sleep(100);
};

try {
  await waitStage("intro", 60000);
  await waitQuiet(20000); // greeting
  log("candidate: self-introduction");
  await sayAndWait(pcmChunks(args.intro));
  await sleep(300);
  const done = await room.localParticipant!.performRpc({ destinationIdentity: agentIdentity, method: "interview.done", payload: "" }).catch((e: unknown) => `error ${String(e)}`);
  log(`candidate: clicked Done -> ${done}`);

  if (!(await waitStage("experience", 60000))) throw new Error("never reached Round 1");
  await waitQuiet(20000);
  log("candidate: talking non-stop to force a cut-in");
  say(pcmChunks(args.intro, 8));
  await waitStage("technical", 90000);
  queue = [];
  log("candidate: silent through Round 2");

  if (!(await waitStage("coding", 90000))) throw new Error("never reached Round 3");
  await waitQuiet(20000);
  log("candidate: sharing screen with buggy code");
  const screen = new VideoSource(1280, 720);
  const screenFrame = await makeScreenFrame();
  const screenTrack = LocalVideoTrack.createVideoTrack("screen", screen);
  const screenOpts = new TrackPublishOptions();
  screenOpts.source = TrackSource.SOURCE_SCREENSHARE;
  await room.localParticipant!.publishTrack(screenTrack, screenOpts);
  const pushScreen = setInterval(() => screen.captureFrame(screenFrame), 500);
  await sleep(4000);
  log("candidate: submits the buggy code for review");
  const buggy = await submitCode(BUGGY_JAVA);
  await waitReview(buggy, 40000);
  await waitQuiet(20000);
  log("candidate: submits a fixed version");
  const fixed = await submitCode(FIXED_PYTHON);
  await waitReview(fixed, 40000);
  await waitStage("wrapup", 90000);
  clearInterval(pushScreen);
  await waitStage("ended", 90000);
  const endedAt = performance.now();
  const end = performance.now() + 15000;
  while (agentLeftAt === null && performance.now() < end) await sleep(100);
  log(agentLeftAt !== null ? `interviewer left the room ${Math.round(agentLeftAt - endedAt)} ms after "ended"` : "interviewer did NOT leave within 15 s");
} catch (error) {
  log(`ERROR ${error instanceof Error ? error.message : error}`);
} finally {
  running = false;
  console.log("\n--- stages");
  for (const s of stageLog) console.log(s);
  console.log("\n--- floor");
  console.log(turnLog.join("\n") || "(never)");
  console.log("\n--- code review updates");
  console.log(reviewLog.length ? reviewLog.join("\n") : "(none)");
  console.log("\n--- interviewer started speaking over the candidate");
  console.log(overlaps.length ? overlaps.join("\n") : "(never)");
  console.log("\n--- transcript");
  console.log([...segments.values()].join("\n"));
  await room.disconnect();
  process.exit(0);
}
