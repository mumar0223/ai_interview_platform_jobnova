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
3. **Hard deadline.** The controller waits up to 2 s for a pause, then moves on anyway. If the
   candidate is still talking, the interviewer cuts in ("Sorry to stop you there…"): the cut-in's
   instructions go in as the last part of the candidate's open turn and close it, so Gemini hears
   the answer so far and then the instructions.
4. **One switch only.** A lock keeps the tool call and the timer from both moving the stage.

### Turns and the candidate's audio

The interview is turn-based. Gemini hears the candidate's audio directly (no speech-to-text
step), the way the reference app does it with hold-to-talk, except that the call decides when a
turn starts and ends instead of a held button (`floor.ts`, `gemini-turns.ts`):

- **The candidate's turn** opens when the interviewer stops talking and hands over (`handOver`
  tool, with the seconds the candidate gets; the counter shows in the call). Gemini gets
  `activityStart`, then every piece of their audio, pauses included.
- **It ends only two ways:** the candidate clicks **Done** (or presses Space), or the counter
  runs out. Then Gemini gets a private timing note and `activityEnd`, and replies. No voice
  detector or turn detector ends a turn, so thinking pauses are never cut off, and noise can't
  end or interrupt an answer.
- **The audio is the browser's own, unfiltered,** recorded like the reference app's recorder:
  one channel with the browser's echo cancellation, noise suppression and auto gain (voice
  isolation off), at 16 kHz in 40 ms pieces of 16-bit PCM. The browser sends the pieces of the
  candidate's turn as raw data packets to the agent, which passes them to Gemini unchanged
  (`use-candidate-audio.ts`, `MIC_AUDIO`). Camera and screen frames also go only during the
  candidate's turn. LiveKit's voice detector still listens to the call's normal mic track, but
  only to know whether the candidate is speaking.
- **Cutting in.** While the interviewer talks, the browser compares the echo-cancelled mic with
  the interviewer's audio and asks the agent to stop only for a clear voice spike ("wait,
  wait"). The candidate's turn then starts with the audio from just before the spike.
- **Every answer gets a spoken reply.** If Gemini answers with text only (it sometimes writes
  "<!-- No speech -->") or not at all within 8 s, the interviewer asks the candidate to repeat.
  A turn closed without any audio (a muted mic) gets 200 ms of silence, because Vertex ends
  the whole session on "No audio present in the turn".
- **Silence check-ins** only happen when no answer counter is running (the coding round): the
  counter already ends a silent answer.

  | | 1st | 2nd | 3rd |
  |---|---|---|---|
  | Round 3, coding | 40 s ("Talk me through it") | +50 s (offer a hint) | +60 s (firmer check-in) |

The raw audio costs about 256 kbps of upload during the candidate's turns. With the agent
running on the same machine as the browser (local development), it also raised round trips on
the call's data channel (Done, code submissions) from about 0.25–0.6 s to 0.7–6 s on a slow
connection in testing. In production the agent runs elsewhere, so only the browser's half of
that traffic is on the candidate's connection.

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
- Gemini's automatic activity detection is off (the agent sends turn start and end), and
  `proactivity` is off: it answered finished turns with a literal "<no speech>".
- A turn with no audio in it closes the whole Vertex session (1007), so empty turns get a
  moment of silence.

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
│  │  ├─ vision.ts             camera / screen frames → Gemini Live (during the candidate's turn)
│  │  ├─ floor.ts              who has the floor: turns, Done, answer counter, cut-ins, silent replies
│  │  ├─ gemini-turns.ts       turn start/end and the candidate's raw audio → Gemini Live
│  │  ├─ silence-watch.ts      "are you still there?" check-ins
│  │  ├─ avatar.ts             Tavus avatar, falls back to voice-only on failure or mid-call
│  │  ├─ switchable-output.ts  the interviewer's voice output, movable from the avatar to the room
│  │  ├─ fake-avatar.ts        test stand-in for Tavus (AVATAR_FAKE=true), no Tavus minutes
│  │  ├─ session-logging.ts    reply timing + debug transcripts
│  │  ├─ config.ts             loads and validates env vars
│  │  └─ google-auth.ts        service-account env vars → Vertex credentials
│  └─ scripts/
│     ├─ candidate.ts          scripted candidate's mic, sent the way the browser sends it
│     ├─ smoke-test.ts         reply latency after Done, and cutting in, over real WebRTC
│     ├─ echo-test.ts          speaker echo must not interrupt; cut-in at normal volume must
│     ├─ turn-test.ts          hesitant answer with long pauses (+ optional background noise)
│     ├─ language-test.ts      greeting and an English answer in each interview language
│     ├─ review-test.ts        code reviewer accuracy on known-good and buggy solutions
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

The flow test introduces itself with a 3 s pause in the middle and clicks Done, talks non-stop
through Round 1 (the interviewer must cut in), stays silent in Round 2, shares a screen with
buggy Two Sum code in Round 3 and submits it and then a fix for review, then waits for the
goodbye.

Turn-based audio, `gemini-3.8-live` in `asia-south1`, LiveKit Cloud India South, agent on the
same machine as the test:

| Measure | Result |
|---|---|
| Done → interviewer starts replying | 1.1 s on a good connection, 4–9 s when it was congested |
| Candidate cuts in → interviewer goes quiet | 0.3–0.9 s |
| Thinking pause inside an answer (3 s) | never ends the turn |
| Audio sent vs. received by the agent (60 s answer) | 61 of 63 s, no late pieces |
| Role check (token route) | about 1–2.5 s |

Tests can use `AVATAR_FAKE=true` (optionally `AVATAR_FAKE_LEAVE_SEC=40`) for a stand-in avatar
that plays the interviewer's voice like Tavus and can leave mid-call, and `TURN_AUDIO_DIR` to
save each candidate turn as a WAV file, exactly as Gemini got it.

The Vertex service account needs only the **Vertex AI User** role.

## Status

- [x] Phase 0: project setup, agent worker registers with LiveKit
- [x] Phase 1: voice loop with Gemini Live
- [x] Phase 2: Tavus avatar, shadcn/ui interface with light and dark themes
- [x] Phase 3: intro + 3 timed rounds, cut-ins, camera and screen vision, role check, pre-join
- [x] Phase 4: code review, emotions, silence handling, interviewer style
- [x] Phase 5: grading report, saved interviews
- [x] Turn-based audio like the reference app, avatar fallback mid-call
- [ ] Phase 6: deployment
