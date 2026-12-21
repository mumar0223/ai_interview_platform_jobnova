# Jobnova AI Mock Interview

A real-time mock coding interview over a video call with a talking AI interviewer. The
interviewer sees the candidate's camera, follows up on what they say, runs a fixed set of
timed rounds, and watches their shared screen during the coding round.

- **Voice model:** Gemini Live (`gemini-3.8-live`) on Vertex AI, speech in and speech out, with
  camera and screen frames as video input.
- **Agent framework:** LiveKit Agents (Node), one agent per interview stage with handoff.
- **Avatar:** Tavus, lip-synced to the interviewer's audio.
- **Web app:** Next.js. Its only server code is the token route, which also checks the role.

## The interview

| Stage | Standard | Quick | What happens |
|---|---|---|---|
| Introduction | 2 min | 1 min | Name, current role, experience |
| Round 1 · Past experience | 5 min | 2 min | Deep dive on real projects the candidate mentioned |
| Round 2 · Technical concepts | 5 min | 2 min | Questions made up live for the role and level |
| Round 3 · Live coding | 10 min | 4 min | A LeetCode problem (card with link in the chat), screen share, pasted code |
| Wrap-up | 1 min | 45 s | Candidate questions, goodbye |

Only software engineering roles are accepted. Before a room is created, the token route asks a
fast Vertex text model (`gemini-3.5-flash-lite`) whether the role is a CS role, and gets a cleaned
up title back ("sde2" → "Software Development Engineer II"). If the model is slow, a second
request is sent after 1.5 s; if both fail, a keyword check decides.

### How stages change

Each stage is a separate LiveKit agent. All of them share the same tool objects, so a handoff
only changes the instructions and Gemini Live keeps the same session (no reconnect, no gap).

1. **The interviewer decides.** It calls `finishStage` with a summary and highlights, which hands
   off to the next agent. The call is refused before a minimum time (25% of the intro, 40% of a
   round). If the interviewer asked a question in the same turn, it waits for the answer first.
2. **Soft deadline at 80%.** The interviewer is told quietly to wrap up after the current answer.
3. **Hard deadline.** The controller waits up to 3 s for a pause, then moves on anyway. If the
   candidate is still talking, the interviewer cuts in ("Sorry to stop you there…"): for that
   line the candidate's audio is swapped for silence, so Gemini closes their turn and can't be
   talked over, and the transition line is sent as the last part of that turn.
4. **One switch only.** A lock keeps the tool call and the timer from both moving the stage.

### Turn-taking, noise and silence

Gemini hears the candidate's raw audio; there is no speech-to-text step. What changes is who
decides that the candidate has finished:

- **LiveKit decides turns, not Gemini.** Gemini's own detection only counts silence, so a
  thinking pause ended the turn: even at 1.5 s it cut a hesitant answer twice. Now Silero VAD
  finds speech and LiveKit's multimodal turn detector listens to *how* the candidate speaks to
  tell a pause from the end of an answer. Endpointing is dynamic: about 0.4 s when the answer
  is clearly over, up to `TURN_PATIENCE_MS` (3 s) when it isn't.
- **Noise and echo are removed before anyone listens.** ai-coustics Voice Focus (LiveKit
  Cloud) keeps the main speaker and drops background noise, other voices and leftover speaker
  echo, so they don't start turns or show up as phantom "hello"/"thanks" bubbles.
- **Adaptive interruptions.** "Mm-hm" and short noises don't stop the interviewer.
- **Silence check-ins.** When neither side has spoken (noise doesn't count) the interviewer
  checks in, worded naturally by Gemini, and mentions a muted mic if it sees one. The same
  timings apply in every interview length:

  | | 1st | 2nd | 3rd |
  |---|---|---|---|
  | Intro, Rounds 1–2, wrap-up | 15 s ("Take your time…" / "Still with me?") | +20 s ("Can you hear me?") | +25 s (skip, ask something else) |
  | Round 3, coding | 40 s ("Talk me through it") | +50 s (offer a hint) | +60 s (firmer check-in) |

`gemini-turns.ts` adapts the plugin's turn signals for Gemini Live: it keeps the first 2 s of
speech (Gemini missed "Hi" otherwise), lets answers shorter than 0.5 s through, only opens a
turn on real speech, and sends one end-of-turn signal so each turn gets exactly one reply
(the plugin's two signals produced a junk "<no speech>" reply plus a late real one).

## How it connects

```
Browser ──WebRTC──> LiveKit Cloud <──── Agent worker ──WebSocket──> Vertex AI Gemini Live
   ↑ token from                              │      (audio + 1 fps camera/screen frames)
   Next.js /api/token                        └──> Tavus avatar joins the room (lip-synced video)
     (role check: Vertex flash-lite)
```

The agent worker is a long-running Node process. It registers with LiveKit, waits for an
interview to be dispatched, then joins that room as the interviewer. Google credentials stay
on the server; the browser only receives a LiveKit token.

Gemini Live details that shaped the agent:
- Audio+video sessions are capped at 2 minutes without context window compression, so it's on.
- The LiveKit Google plugin doesn't forward video yet, so `vision.ts` encodes frames itself.
- Vertex rejects the plugin's default non-blocking tool responses for 3.8 models, so tools
  are declared `BLOCKING`.
- Gemini's automatic activity detection is off (LiveKit sends turn start and end), and
  `proactivity` is off: with LiveKit deciding turns it answered with a literal "<no speech>".

## Project layout

```
my-app/
├─ app/
│  ├─ page.tsx               setup → pre-join check → interview room → done
│  └─ api/token/route.ts     role check, LiveKit token + interviewer dispatch
├─ lib/role-check.ts         Vertex flash-lite role classifier (hedged, with keyword fallback)
├─ components/
│  ├─ interview/             setup form, pre-join, room, stage tracker, transcript, problem card
│  └─ ui/                    shadcn/ui components (Base UI, neutral theme)
├─ agent/                    LiveKit Agents worker (@jobnova/agent)
│  ├─ src/
│  │  ├─ main.ts               worker entry: Gemini Live session per interview
│  │  ├─ interview.ts          stage agents, deadlines, cut-ins, handoffs, end of interview
│  │  ├─ prompts.ts            interviewer persona and per-stage instructions
│  │  ├─ problems.ts           verified LeetCode problem bank, picked by experience level
│  │  ├─ vision.ts             camera / screen frames → Gemini Live
│  │  ├─ gemini-turns.ts       LiveKit turn signals adapted for Gemini Live
│  │  ├─ silence-watch.ts      "are you still there?" check-ins
│  │  ├─ avatar.ts             Tavus avatar, falls back to voice-only on failure
│  │  ├─ session-logging.ts    reply timing + debug transcripts
│  │  ├─ config.ts             loads and validates env vars
│  │  └─ google-auth.ts        service-account env vars → Vertex credentials
│  └─ scripts/
│     ├─ smoke-test.ts         reply latency and interruption, over real WebRTC
│     ├─ turn-test.ts          hesitant answer with long pauses (+ optional background noise)
│     └─ flow-test.ts          full scripted interview: cut-in, silence, screen share, pasted code
├─ shared/                   stages, durations, schemas used by both (@jobnova/shared)
└─ .env.example              every variable the app and agent need
```

## Setup

Requires Node 24 or newer (the agent runs TypeScript directly with Node's type stripping).

```bash
npm install
cp .env.example .env    # then fill in LiveKit, Vertex AI and Tavus values
npm run dev             # starts the web app (http://localhost:3000) and the agent
```

Only run one agent worker at a time: LiveKit spreads interviews across every worker
registered as `jobnova-interviewer`.

| Script | What it does |
|---|---|
| `npm run dev` | Web app and agent worker together |
| `npm run dev:web` / `npm run dev:agent` | One of them on its own |
| `npm run typecheck` | Type-checks the web app and the agent |
| `npm run lint` | Lints the web app |
| `npm run build` / `npm run start:agent` | Production web build / production agent worker |

### Tests over real WebRTC

Both scripts join a room as a scripted candidate. Audio files are raw PCM, 16 kHz mono 16-bit.

```bash
# Reply latency and interruption handling
npm run smoke -w @jobnova/agent -- --intro intro.pcm --interrupt interrupt.pcm

# Whole interview: run the agent with INTERVIEW_PACE=test (and CODING_PROBLEM=two-sum)
node agent/scripts/flow-test.ts --intro intro.pcm
```

The flow test introduces itself, talks non-stop through Round 1 (the interviewer must cut in),
stays silent in Round 2, shares a screen with buggy Two Sum code in Round 3 and pastes a fix
into the chat, then waits for the goodbye.

Hesitant-answer test (55 s answer with 2.2 s and 1.8 s thinking pauses, synthetic voice),
`gemini-3.8-live` in `asia-south1`, LiveKit Cloud India South:

| Turn detection | Cut off mid-answer | Reply after the answer |
|---|---|---|
| Gemini, 0.6 s silence (before) | 1 of 1 runs | 1.8 s |
| Gemini, 1.5 s silence, low sensitivity | 3 of 3 runs (twice each) | 0–4.4 s |
| LiveKit turn detector, 3 s patience, avatar off | 0 of 5 runs (2 with noise) | 4.1–5.6 s |
| LiveKit turn detector, 3 s patience, avatar on + noise | 1 of 2 runs | 4.2–5.1 s |

The reply waits the full patience when the turn detector isn't sure the answer is over,
which it often wasn't for the synthetic test voice; real speech usually ends more clearly.
`TURN_PATIENCE_MS` trades cut-offs against reply speed.

| Other measures | Result |
|---|---|
| Candidate interrupts → interviewer goes quiet | 1.0–1.9 s (Phase 1 measurement) |
| Role check (token route) | about 1–2.5 s |

The Vertex service account needs only the **Vertex AI User** role.

## Status

- [x] Phase 0: project setup, agent worker registers with LiveKit
- [x] Phase 1: voice loop with Gemini Live
- [x] Phase 2: Tavus avatar, shadcn/ui interface with light and dark themes
- [x] Phase 3: intro + 3 timed rounds, cut-ins, camera and screen vision, role check, pre-join
- [ ] Phase 4: emotions, silence handling, interviewer style
- [ ] Phase 5: grading report
- [ ] Phase 6: deployment
