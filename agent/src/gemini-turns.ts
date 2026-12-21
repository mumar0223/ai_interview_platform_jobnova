import { voice } from "@livekit/agents";

type ClientEvent = { type: string; value: Record<string, unknown> };
type Patchable = {
  sendClientEvent: (event: ClientEvent) => void;
  inUserActivity: boolean;
  emit: (event: string | symbol, ...args: unknown[]) => boolean;
  /** The plugin's copy of the conversation, including replies that were generated but never played. */
  _chatCtx?: { items: { type: string; role?: string; textContent?: string }[] };
  /** generateReply's wait for Gemini to start a generation. */
  pendingGenerationFut?: { done: boolean; reject: (error: Error) => void };
  [PATCHED]?: true;
};

const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);

/** True when `heard` is (nearly) a copy of one of the interviewer's recent replies. */
function echoesInterviewer(heard: string, ctx: Patchable["_chatCtx"]): boolean {
  const h = words(heard);
  if (h.length < 6 || !ctx) return false;
  const recent = ctx.items.filter((i) => i.type === "message" && i.role === "assistant").slice(-4);
  return recent.some((item) => {
    const said = new Set(words(item.textContent ?? ""));
    const shared = h.filter((w) => said.has(w)).length;
    return shared / h.length >= 0.85;
  });
}
const PATCHED = Symbol("jobnova.geminiTurnsPatched");

export type GeminiTurnHooks = {
  /** Replays audio (16 kHz mono) as if it had just been heard, before the next turn opens. */
  injectAudio: (pcm: Int16Array) => void;
  /** Drops audio buffered while no turn was open (it may be stale, e.g. echo). */
  clearPreroll: () => void;
  /**
   * Opens the candidate's turn right now (a barge-in): tells Gemini its reply was interrupted and
   * sends the buffered audio, so it hears the candidate from their first word.
   */
  beginTurn: () => void;
};

const CHUNK_SAMPLES = 800; // 50 ms at 16 kHz, like the plugin's own chunks

/** Audio kept from before a turn opens (the plugin sends 50 ms chunks): 2 s. */
const PREROLL_CHUNKS = 40;
/** A turn LiveKit ends without having opened one still counts if speech ended this recently. */
const SHORT_TURN_WINDOW_MS = 4000;
/** Gemini reports what the candidate said when it replies: at most this long after they stopped. */
const RECENT_SPEECH_MS = 12_000;
const DEBUG = process.env.GEMINI_TURNS_DEBUG === "1";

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
 * 5. Each plain end of a candidate turn carries a private timing note (`turnNote`), so the reply
 *    knows how much time is left. Replies with their own instructions don't get one.
 * 6. Hooks for the floor control: replay the start of a barge-in, and drop stale buffered audio.
 *
 * @param turnNote Text sent along with each finished candidate turn, or null for none.
 */
export function fixGeminiTurnSignals(
  session: voice.AgentSession,
  turnNote?: () => string | null,
  /** True when a reply Gemini starts by itself right now shouldn't play (filler after handOver). */
  dropReply?: () => boolean,
): GeminiTurnHooks | null {
  let rt: Patchable | undefined;
  try {
    rt = session.currentAgent.getActivityOrThrow().realtimeLLMSession as unknown as Patchable;
  } catch {
    return null;
  }
  if (!rt || typeof rt.sendClientEvent !== "function" || rt[PATCHED]) return null;
  const target = rt;
  const rawSend = target.sendClientEvent.bind(target);
  const send = (event: ClientEvent) => {
    if (DEBUG && !(event.value?.audio !== undefined || event.value?.video !== undefined)) {
      const v = event.value ?? {};
      const kind = event.type === "realtime_input" ? Object.keys(v).join(",") : `${event.type}(turns=${((v.turns as unknown[]) ?? []).length},complete=${String(v.turnComplete)})`;
      console.log(`[gemini-turns] ${new Date().toISOString().slice(11, 23)}   ->gemini ${kind}`);
    }
    rawSend(event);
  };

  let activityOpen = false;
  let pendingContent = false;
  let heldEnd: ClientEvent | null = null;
  const preroll: ClientEvent[] = [];
  let lastSpeechAt = 0;
  /** The candidate spoke since the last turn Gemini heard (too briefly for the plugin to open one). */
  let unheardSpeech = false;
  session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
    if (ev.newState === "speaking" || ev.oldState === "speaking") lastSpeechAt = Date.now();
    if (ev.newState === "speaking") unheardSpeech = true;
  });

  /** Sends the held activityEnd; for a plain end of the candidate's turn, the timing note goes first. */
  const flushEnd = (withNote = false) => {
    if (!heldEnd) return;
    const note = withNote ? turnNote?.() : null;
    if (note) send({ type: "content", value: { turns: [{ role: "user", parts: [{ text: note }] }], turnComplete: false } });
    send(heldEnd);
    heldEnd = null;
  };
  const openTurn = () => {
    activityOpen = true;
    unheardSpeech = false;
    send({ type: "realtime_input", value: { activityStart: {} } });
    for (const chunk of preroll.splice(0)) send(chunk);
  };

  target.sendClientEvent = (event: ClientEvent) => {
    const value = event.value ?? {};
    const isInput = event.type === "realtime_input";
    if (DEBUG && !(isInput && (value.audio !== undefined || value.video !== undefined))) {
      const kind = isInput ? Object.keys(value).join(",") : `${event.type}(turns=${((value.turns as unknown[]) ?? []).length},complete=${String(value.turnComplete)})`;
      console.log(`[gemini-turns] ${new Date().toISOString().slice(11, 23)} plugin->${kind} open=${activityOpen} user=${session.userState} agent=${session.agentState} unheard=${unheardSpeech} held=${Boolean(heldEnd)}`);
    }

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
      // generateReply sends its content message synchronously right after activityEnd; if none
      // comes, this was a plain end of the candidate's turn.
      queueMicrotask(() => flushEnd(true));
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
          flushEnd(true); // activityEnd alone asks for the reply
          return;
        }
        send({ ...event, value: { ...value, turnComplete: false } });
        flushEnd();
        return;
      }
      if (turns.length > 0) pendingContent = false; // a content turn with turnComplete asks itself
      if (turns.length === 0 && value.turnComplete === true && activityOpen) {
        // A turn opened by beginTurn (barge-in) that the plugin never knew about: close it here.
        activityOpen = false;
        heldEnd = { type: "realtime_input", value: { activityEnd: {} } };
        flushEnd(true);
        return;
      }
      if (turns.length === 0 && value.turnComplete === true) {
        // Only for speech Gemini hasn't heard yet: generateReply also sends an empty "turn
        // complete" (after a tool, a handoff), and replaying old audio then made Gemini think the
        // candidate spoke, cutting off the interviewer's own line.
        if (unheardSpeech && Date.now() - lastSpeechAt < SHORT_TURN_WINDOW_MS && preroll.length >= 4) {
          // LiveKit ended a turn that was too short to open one: open it now with the buffered
          // audio so Gemini hears the answer, and let activityEnd request the reply.
          openTurn();
          activityOpen = false;
          heldEnd = { type: "realtime_input", value: { activityEnd: {} } };
          flushEnd(true);
        }
        // Otherwise there's nothing new for Gemini to answer (right after a tool call or handoff,
        // or after a cut-in muted the mic); an empty "turn complete" only produced a "(No speech
        // detected)" reply. Gemini answers a tool result by itself. LiveKit is still waiting for
        // this request to start a generation, though, and waited 5 s for it (the gap after
        // finishStage): end that wait now.
        else {
          const fut = target.pendingGenerationFut;
          if (fut && !fut.done) {
            target.pendingGenerationFut = undefined;
            fut.reject(new Error("nothing new for Gemini to answer; it replies to tool results by itself"));
          }
        }
        return;
      }
    }

    flushEnd();
    send(event);
  };

  const hooks: GeminiTurnHooks = {
    injectAudio: (pcm) => {
      if (activityOpen) return;
      for (let i = 0; i < pcm.length; i += CHUNK_SAMPLES) {
        const chunk = pcm.subarray(i, i + CHUNK_SAMPLES);
        const data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("base64");
        preroll.push({ type: "realtime_input", value: { audio: { mimeType: "audio/pcm", data } } });
        if (preroll.length > PREROLL_CHUNKS) preroll.shift();
      }
    },
    clearPreroll: () => {
      preroll.length = 0;
    },
    beginTurn: () => {
      flushEnd();
      if (activityOpen) return;
      openTurn();
      // So the plugin ends this turn itself (activityEnd) when LiveKit decides the candidate is done.
      target.inUserActivity = true;
    },
  };

  // 7. Gemini sometimes reports the interviewer's own interrupted reply as the candidate's
  //    input transcription (seen when a bridge line was cut before it played, with the
  //    candidate silent). It then showed up as "You" in the transcript. Drop such echoes.
  //    Also drop "candidate" transcripts that arrive when the candidate hasn't spoken at all lately:
  //    with their audio off toward the AI while it talks, those can only be Gemini's own words.
  // 8. When Gemini starts a reply by itself (its line after a tool result, e.g. the transition
  //    after finishStage), the plugin reports "input speech started" as if the candidate had
  //    spoken. LiveKit then marked the candidate as speaking, interrupted the interviewer, and the
  //    interrupt sent Gemini an activityStart that cut the line off after one word ("Let's").
  //    LiveKit's VAD is what hears the candidate, so that event only passes when it does.
  // 9. Gemini answers every tool result. After handOver that answer is filler ("The microphone is
  //    open.") over the candidate's turn: LiveKit never hears about that generation, so it isn't
  //    played or shown.
  const emit = target.emit.bind(target);
  target.emit = (event, ...args) => {
    if (event === "input_speech_started" && session.userState !== "speaking") return false;
    if (event === "generation_created" && !(args[0] as { userInitiated?: boolean } | undefined)?.userInitiated && dropReply?.()) {
      return false;
    }
    if (event === "input_audio_transcription_completed") {
      const transcript = (args[0] as { transcript?: string } | undefined)?.transcript ?? "";
      if (echoesInterviewer(transcript, target._chatCtx)) return false;
      if (Date.now() - lastSpeechAt > RECENT_SPEECH_MS && session.userState !== "speaking") return false;
    }
    return emit(event, ...args);
  };
  target[PATCHED] = true;
  return hooks;
}
