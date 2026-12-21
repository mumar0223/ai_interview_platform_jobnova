import { voice } from "@livekit/agents";

type ClientEvent = { type: string; value: Record<string, unknown> };
type Patchable = {
  sendClientEvent: (event: ClientEvent) => void;
  inUserActivity: boolean;
  [PATCHED]?: true;
};
const PATCHED = Symbol("jobnova.geminiTurnsPatched");

/** Audio kept from before a turn opens (the plugin sends 50 ms chunks): 2 s. */
const PREROLL_CHUNKS = 40;
/** A turn LiveKit ends without having opened one still counts if speech ended this recently. */
const SHORT_TURN_WINDOW_MS = 4000;

/**
 * Fixes how LiveKit's turn signals reach Gemini Live when LiveKit decides turns (Gemini's own
 * activity detection is off; the plugin sends `activityStart` / `activityEnd`). Gemini only
 * listens to audio between those two signals, so they have to be right.
 *
 * 1. Keep the start of what the candidate says. The plugin opens a turn only after 0.5 s of
 *    speech, so Gemini missed the first word ("Hi, I'm Priya" was heard as "I'm Priya"). The
 *    last 2 s of audio is kept and replayed right after `activityStart`.
 * 2. Short answers count. A quick "Yes." is shorter than 0.5 s, so the plugin never opened a
 *    turn for it and Gemini heard nothing. If LiveKit ends a turn that was never opened and the
 *    candidate just spoke, the turn is opened, the buffered audio replayed, and closed.
 * 3. Only real speech opens a turn. The plugin also sends `activityStart` when the interviewer
 *    is interrupted for other reasons (e.g. an agent handoff), which made Gemini drop the
 *    reply it was about to give. It's forwarded only while LiveKit's VAD hears the candidate.
 * 4. One reply per turn. The plugin ends a turn with `activityEnd` plus an empty "turn
 *    complete" message, and Gemini answered both (a junk "<no speech>" text, then the real
 *    reply 1–2 s later). The empty message is dropped. If it carries instructions (a cut-in),
 *    they go first inside the open turn, then `activityEnd`, so the reply follows them.
 */
export function fixGeminiTurnSignals(session: voice.AgentSession): void {
  let rt: Patchable | undefined;
  try {
    rt = session.currentAgent.getActivityOrThrow().realtimeLLMSession as unknown as Patchable;
  } catch {
    return;
  }
  if (!rt || typeof rt.sendClientEvent !== "function" || rt[PATCHED]) return;
  const target = rt;
  const send = target.sendClientEvent.bind(target);

  let activityOpen = false;
  let pendingContent = false;
  let heldEnd: ClientEvent | null = null;
  const preroll: ClientEvent[] = [];
  let lastSpeechAt = 0;
  session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
    if (ev.newState === "speaking" || ev.oldState === "speaking") lastSpeechAt = Date.now();
  });

  const flushEnd = () => {
    if (heldEnd) send(heldEnd);
    heldEnd = null;
  };
  const openTurn = () => {
    activityOpen = true;
    send({ type: "realtime_input", value: { activityStart: {} } });
    for (const chunk of preroll.splice(0)) send(chunk);
  };

  target.sendClientEvent = (event: ClientEvent) => {
    const value = event.value ?? {};
    const isInput = event.type === "realtime_input";

    if (isInput && value.audio !== undefined && !activityOpen) {
      preroll.push(event);
      if (preroll.length > PREROLL_CHUNKS) preroll.shift();
      return; // Gemini ignores audio outside a turn anyway
    }

    if (isInput && value.activityStart !== undefined) {
      flushEnd();
      if (activityOpen) return;
      if (session.userState !== "speaking") {
        target.inUserActivity = false; // not real speech: let the plugin open one later
        return;
      }
      openTurn();
      return;
    }

    if (isInput && value.activityEnd !== undefined) {
      flushEnd();
      if (!activityOpen) return;
      activityOpen = false;
      heldEnd = event;
      // generateReply sends its content message synchronously right after activityEnd.
      queueMicrotask(flushEnd);
      return;
    }

    if (event.type === "content") {
      const turns = (value.turns as unknown[] | undefined) ?? [];
      if (turns.length > 0 && value.turnComplete === false) {
        // Context added without asking for a reply yet (e.g. pasted code in the chat): the
        // empty "turn complete" that follows is the reply request and must go through.
        pendingContent = true;
        flushEnd();
        send(event);
        return;
      }
      if (turns.length === 0 && value.turnComplete === true && pendingContent && !heldEnd) {
        pendingContent = false;
        send(event);
        return;
      }
      if (heldEnd) {
        pendingContent = false;
        if (turns.length === 0) {
          flushEnd(); // activityEnd alone asks for the reply
          return;
        }
        send({ ...event, value: { ...value, turnComplete: false } });
        flushEnd();
        return;
      }
      if (turns.length > 0) pendingContent = false; // a content turn with turnComplete asks itself
      if (turns.length === 0 && value.turnComplete === true) {
        if (Date.now() - lastSpeechAt < SHORT_TURN_WINDOW_MS && preroll.length >= 4) {
          // LiveKit ended a turn that was too short to open one: open it now with the buffered
          // audio so Gemini hears the answer, and let activityEnd request the reply.
          openTurn();
          activityOpen = false;
          send({ type: "realtime_input", value: { activityEnd: {} } });
        }
        // Otherwise there's no audio for Gemini to answer (e.g. right after a cut-in muted the
        // mic); an empty "turn complete" only produced a "(No speech detected)" reply.
        return;
      }
    }

    flushEnd();
    send(event);
  };
  target[PATCHED] = true;
}
