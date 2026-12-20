# Jobnova AI Mock Interview

A real-time AI mock interview with a talking avatar. The interviewer runs the
self-introduction and past-experience stages, switches between them smoothly, and falls
back to a timer if the normal switch never triggers.

- **Voice model:** Gemini Live (`gemini-3.8-live`) on Vertex AI, speech in and speech out.
- **Agent framework:** LiveKit Agents (Node), one agent per interview stage with handoff.
- **Avatar:** Tavus, lip-synced to the interviewer's audio.
- **Web app:** Next.js. Its only server code is a LiveKit token route.

## How it connects

```
Browser ──WebRTC──> LiveKit Cloud <──── Agent worker ──WebSocket──> Vertex AI Gemini Live
   ↑ token from                              │
   Next.js /api/token                        └──> Tavus avatar joins the room (lip-synced video)
```

The agent worker is a long-running Node process. It registers with LiveKit, waits for an
interview to be dispatched, then joins that room as the interviewer. Google credentials
stay on the worker; the browser only receives a LiveKit token.

## Project layout

```
my-app/
├─ app/
│  ├─ page.tsx           setup form -> interview room
│  └─ api/token/route.ts LiveKit token + interviewer dispatch
├─ components/
│  ├─ interview/    setup form, room (avatar video, transcript, mic control)
│  └─ ui/           shadcn/ui components (Base UI, neutral theme)
├─ agent/           LiveKit Agents worker (@jobnova/agent)
│  ├─ src/
│  │  ├─ main.ts            worker entry: Gemini Live session per interview
│  │  ├─ avatar.ts          Tavus avatar, falls back to voice-only on failure
│  │  ├─ prompts.ts         interviewer persona and voice rules
│  │  ├─ session-logging.ts reply timing + debug transcripts
│  │  ├─ config.ts          loads and validates env vars
│  │  └─ google-auth.ts     service-account env vars -> Vertex credentials
│  └─ scripts/smoke-test.ts end-to-end voice test over real WebRTC
├─ shared/          constants and types used by both (@jobnova/shared)
└─ .env.example     every variable the app and agent need
```

## Setup

Requires Node 24 or newer (the agent runs TypeScript directly with Node's type stripping).

```bash
npm install
cp .env.example .env    # then fill in LiveKit, Vertex AI and Tavus values
npm run dev             # starts the web app (http://localhost:3000) and the agent
```

| Script | What it does |
|---|---|
| `npm run dev` | Web app and agent worker together |
| `npm run dev:web` / `npm run dev:agent` | One of them on its own |
| `npm run typecheck` | Type-checks the web app and the agent |
| `npm run lint` | Lints the web app |
| `npm run build` / `npm run start:agent` | Production web build / production agent worker |

### End-to-end voice test

With the web app and agent running, the smoke test joins a room as a candidate over real
WebRTC, plays a recorded self-introduction, interrupts the interviewer mid-reply, and prints
latencies measured from the candidate's side:

```bash
npm run smoke -w @jobnova/agent -- --intro intro.pcm --interrupt interrupt.pcm
```

Both files are raw PCM, 16 kHz mono 16-bit. Measured with `gemini-3.8-live` in `asia-south1`
and LiveKit Cloud India South:

| Measure | Result |
|---|---|
| Candidate stops speaking -> interviewer starts replying | 1.7–2.6 s (one outlier at 4.5 s) |
| Candidate interrupts -> interviewer goes quiet | 1.0–1.9 s (one outlier at 3.3 s) |

The reply latency includes Gemini's own wait to decide the candidate has finished. With the
Tavus avatar, the avatar joins about 3 s after the agent and its video is 1280x712.

If Tavus fails to start (bad pal, no credits, join timeout), the agent logs the reason and
the interview continues voice-only.

The Vertex service account needs only the **Vertex AI User** role. `asia-south1` (Mumbai)
measured fastest for `gemini-3.8-live`; set `LIVE_VOICE_LOCATION` to change it.

## Status

- [x] Phase 0: project setup, agent worker registers with LiveKit
- [x] Phase 1: voice loop with Gemini Live
- [x] Phase 2: Tavus avatar, shadcn/ui interface with light and dark themes
- [ ] Phase 3: two interview stages, handoff and timer fallback
- [ ] Phase 4: interruption and latency tuning
- [ ] Phase 5: interview UI
- [ ] Phase 6: deployment
