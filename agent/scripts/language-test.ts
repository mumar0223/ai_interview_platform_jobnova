/**
 * One short call per interview language: prints the interviewer's greeting, then answers in
 * English, clicks Done, and prints the reply. In a non-English interview the interviewer should
 * stay in that language and ask the candidate to repeat in it.
 *
 *   node scripts/language-test.ts --intro intro.pcm [--langs hi,es] [--url http://localhost:3000]
 */
import { Room } from "@livekit/rtc-node";
import { parseArgs } from "node:util";
import { CandidateMic, pcmFrames } from "./candidate.ts";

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const speech = pcmFrames(args.intro);

async function call(language: string): Promise<string[]> {
  const res = await fetch(`${args.url}/api/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Priya Sharma", targetRole: "Backend Engineer", pace: "standard", language }),
  });
  if (!res.ok) return [`token route returned ${res.status}`];
  const details = (await res.json()) as { serverUrl: string; participantToken: string };
  const room = new Room();
  const mic = new CandidateMic(room);
  const lines = new Map<string, string>();
  room.registerTextStreamHandler("lk.transcription", async (reader, info) => {
    const text = (await reader.readAll().catch(() => "")).trim();
    const id = reader.info.attributes?.["lk.segment_id"] ?? reader.info.streamId;
    if (text) lines.set(id, `${info.identity.startsWith("candidate-") ? "  candidate" : "interviewer"}: ${text}`);
  });
  await room.connect(details.serverUrl, details.participantToken, { autoSubscribe: true, dynacast: false });
  await mic.start();

  const waitFor = async (cond: () => boolean, ms: number) => {
    const end = performance.now() + ms;
    while (!cond() && performance.now() < end) await sleep(100);
  };
  try {
    await waitFor(() => mic.turn?.owner === "candidate" && lines.size > 0, 60000);
    await sleep(800);
    await mic.sayAndWait(speech);
    await sleep(500);
    lines.set("zz-done", `  (Done -> ${await mic.done()})`);
    await waitFor(() => mic.turn?.owner === "interviewer", 15000);
    await waitFor(() => mic.turn?.owner === "candidate", 25000);
    await sleep(1500);
  } finally {
    mic.stop();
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
