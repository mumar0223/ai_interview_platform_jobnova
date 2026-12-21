import { MIC_AUDIO } from "@jobnova/shared";
import { voice } from "@livekit/agents";

type ClientEvent = { type: string; value: Record<string, unknown> };
type Patchable = {
  sendClientEvent: (event: ClientEvent) => void;
  inUserActivity: boolean;
  emit: (event: string | symbol, ...args: unknown[]) => boolean;
  /** generateReply's wait for Gemini to start a generation. */
  pendingGenerationFut?: { done: boolean; reject: (error: Error) => void };
  /** Called for every (re)connection to Gemini Live. */
  buildConnectConfig?: (...args: unknown[]) => unknown;
  [PATCHED]?: true;
};

const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);

/** True when `heard` is (nearly) a copy of one of `recent`. */
function copiesAny(heard: string, recent: string[]): boolean {
  const h = words(heard);
  if (h.length < 6) return false;
  return recent.some((text) => {
    const said = new Set(words(text));
    const shared = h.filter((w) => said.has(w)).length;
    return shared / h.length >= 0.85;
  });
}
const keepLast = (list: string[], text: string) => {
  list.push(text);
  if (list.length > 4) list.shift();
};
const PATCHED = Symbol("jobnova.geminiTurnsPatched");

/** Gemini reports what the candidate said during their turn or right after it: at most this late. */
const TRANSCRIPT_GRACE_MS = 15_000;
const MIME = `audio/pcm;rate=${MIC_AUDIO.sampleRate}`;
const DEBUG = process.env.GEMINI_TURNS_DEBUG === "1";

/** The candidate's side of the conversation with Gemini Live. */
export type GeminiTurns = {
  /** The candidate's turn starts: Gemini listens from now on (`activityStart`). */
  open: () => void;
  /** A piece of the candidate's mic audio (16 kHz mono PCM, as the browser recorded it). */
  sendAudio: (pcm: Int16Array) => void;
  /** The candidate's turn ends (Done, Space, or time up): the note goes in last, then Gemini replies. */
  close: (note: string | null) => void;
  readonly isOpen: boolean;
};

/**
 * Turns with Gemini Live work like the reference app's hold-to-talk, except that the call decides
 * when a turn starts and ends instead of a held button: `activityStart` when the candidate's turn
 * opens, every piece of their mic audio while it's open, `activityEnd` when they click Done (or
 * press Space, or their answer time runs out). Gemini's own activity detection is off, so it
 * replies only after `activityEnd`, however long they pause in between.
 *
 * The audio is the raw 16 kHz PCM the browser records (see MIC_AUDIO), passed on unchanged. The
 * LiveKit plugin's own input is blocked, since it would race these signals:
 * - its copy of the mic (the call's compressed audio track, which only feeds LiveKit's voice
 *   detector now);
 * - its own `activityStart` / `activityEnd`, sent when the interviewer is interrupted or a reply
 *   is requested;
 * - camera and screen frames outside the candidate's turn (the reference app also sends frames
 *   only while the user holds to talk).
 *
 * When the interviewer has to speak while the candidate's turn is open (a cut-in at time up, a
 * check-in, a code review, a stage change), the reply's instructions go into the open turn and
 * close it, so Gemini hears both the answer so far and the instructions before it replies.
 *
 * @param dropReply True when a reply Gemini starts by itself right now shouldn't play (filler after handOver).
 * @param silentTurn True when the candidate's latest turn had no sound at all, so nothing Gemini
 *   "heard" in it can be theirs.
 */
export function connectGeminiTurns(
  session: voice.AgentSession,
  dropReply?: () => boolean,
  silentTurn?: () => boolean,
): GeminiTurns | null {
  let rt: Patchable | undefined;
  try {
    rt = session.currentAgent.getActivityOrThrow().realtimeLLMSession as unknown as Patchable;
  } catch {
    return null;
  }
  if (!rt || typeof rt.sendClientEvent !== "function" || rt[PATCHED]) return null;
  const target = rt;
  const rawSend = target.sendClientEvent.bind(target);
  const stamp = () => new Date().toISOString().slice(11, 23);
  const send = (event: ClientEvent) => {
    if (DEBUG && event.value?.audio === undefined && event.value?.video === undefined) {
      const v = event.value ?? {};
      const kind = event.type === "realtime_input" ? Object.keys(v).join(",") : `${event.type}(turns=${((v.turns as unknown[]) ?? []).length},complete=${String(v.turnComplete)})`;
      console.log(`[gemini-turns] ${stamp()}   ->gemini ${kind}`);
    }
    rawSend(event);
  };

  let open = false;
  // The plugin's own flag follows ours: it then waits for the turn to end before reconnecting
  // on Gemini's "go away", and never opens or closes a turn of its own.
  const setOpen = (value: boolean) => {
    open = value;
    target.inUserActivity = value;
  };
  /** Whether any audio went into the open turn. */
  let heardAudio = false;
  /** When the candidate's turn last opened or closed. */
  let lastTurnAt = 0;
  // Vertex closes the whole session (1007 "No audio present in the turn.") when a turn ends
  // without any audio in it: their mic was muted, or the interviewer took the floor before the
  // first piece arrived. A moment of silence keeps the turn valid.
  const SILENCE = Buffer.alloc((MIC_AUDIO.sampleRate / 1000) * 200 * 2).toString("base64");
  const endTurn = () => {
    if (!heardAudio) rawSend({ type: "realtime_input", value: { audio: { mimeType: MIME, data: SILENCE } } });
    send({ type: "realtime_input", value: { activityEnd: {} } });
  };

  target.sendClientEvent = (event: ClientEvent) => {
    const value = event.value ?? {};
    if (DEBUG && !(event.type === "realtime_input" && (value.audio !== undefined || value.video !== undefined))) {
      const kind = event.type === "realtime_input" ? Object.keys(value).join(",") : `${event.type}(turns=${((value.turns as unknown[]) ?? []).length},complete=${String(value.turnComplete)})`;
      console.log(`[gemini-turns] ${stamp()} plugin->${kind} open=${open} agent=${session.agentState}`);
    }

    if (event.type === "realtime_input") {
      if (value.audio !== undefined || value.mediaChunks !== undefined) return;
      if (value.activityStart !== undefined || value.activityEnd !== undefined) {
        target.inUserActivity = open;
        return;
      }
      if (value.video !== undefined && !open) return;
      send(event);
      return;
    }

    // Content without turnComplete only adds context (new instructions, chat history) and passes
    // as is, also inside an open turn. With turnComplete it asks for a reply.
    if (event.type === "content" && value.turnComplete === true) {
      const turns = (value.turns as unknown[] | undefined) ?? [];
      if (open) {
        setOpen(false);
        lastTurnAt = Date.now();
        if (turns.length > 0) send({ ...event, value: { ...value, turnComplete: false } });
        endTurn();
        return;
      }
      if (turns.length === 0) {
        // An empty "reply now" (after a tool call or a handoff): Gemini already answers tool
        // results by itself, and an empty request only produced a "(No speech detected)" reply.
        // LiveKit still waits for it to start a generation (5 s, the gap after finishStage): end
        // that wait now.
        const fut = target.pendingGenerationFut;
        if (fut && !fut.done) {
          target.pendingGenerationFut = undefined;
          fut.reject(new Error("nothing new for Gemini to answer; it replies to tool results by itself"));
        }
        return;
      }
    }
    send(event);
  };

  const turns: GeminiTurns = {
    open: () => {
      if (open) return;
      setOpen(true);
      heardAudio = false;
      lastTurnAt = Date.now();
      send({ type: "realtime_input", value: { activityStart: {} } });
    },
    sendAudio: (pcm) => {
      if (!open || pcm.length === 0) return;
      heardAudio = true;
      const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64");
      rawSend({ type: "realtime_input", value: { audio: { mimeType: MIME, data } } });
    },
    close: (note) => {
      if (!open) return;
      setOpen(false);
      lastTurnAt = Date.now();
      if (note) send({ type: "content", value: { turns: [{ role: "user", parts: [{ text: note }] }], turnComplete: false } });
      endTurn();
    },
    get isOpen() {
      return open;
    },
  };

  // - "Input speech started": the plugin reports it whenever Gemini starts a reply by itself (its
  //   line after a tool result, or its first words of input transcription), and LiveKit would
  //   take it as the candidate interrupting the interviewer. Cutting in is the browser's job.
  // - Gemini answers every tool result. After handOver that answer is filler ("The microphone is
  //   open.") over the candidate's turn: LiveKit never hears about that generation, so it isn't
  //   played or shown.
  // - Gemini sometimes reports the interviewer's own interrupted reply as the candidate's words;
  //   and words "heard" long after the candidate's turn can only be Gemini's own. Both are dropped.
  // A new connection (Gemini asked the plugin to reconnect, or the old one failed) starts outside
  // any turn: if the candidate's turn is open, open it again there. Long turns (coding) make this
  // likely in a 20-minute interview.
  const build = target.buildConnectConfig;
  if (typeof build === "function") {
    target.buildConnectConfig = (...args: unknown[]) => {
      const config = build.apply(target, args);
      // (The first connection is made before any turn opens.)
      if (open) {
        heardAudio = false;
        send({ type: "realtime_input", value: { activityStart: {} } });
      }
      return config;
    };
  }

  // Kept here: the plugin's copy of the conversation starts empty at every stage handoff.
  const interviewerSaid: string[] = [];
  const candidateSaid: string[] = [];
  session.on(voice.AgentSessionEventTypes.ConversationItemAdded, ({ item }) => {
    if (item.type === "message" && item.role === "assistant" && item.textContent) keepLast(interviewerSaid, item.textContent);
  });

  const emit = target.emit.bind(target);
  target.emit = (event, ...args) => {
    if (event === "input_speech_started") return false;
    if (event === "generation_created" && !(args[0] as { userInitiated?: boolean } | undefined)?.userInitiated && dropReply?.()) {
      return false;
    }
    if (event === "input_audio_transcription_completed") {
      const { transcript = "", isFinal = false } = (args[0] as { transcript?: string; isFinal?: boolean } | undefined) ?? {};
      // In turns with no sound in them, Gemini reported the interviewer's last line, or the
      // candidate's earlier answer word for word, as what the candidate just said.
      if (silentTurn?.()) return false;
      if (copiesAny(transcript, interviewerSaid) || copiesAny(transcript, candidateSaid)) return false;
      if (!open && Date.now() - lastTurnAt > TRANSCRIPT_GRACE_MS) return false;
      if (isFinal) keepLast(candidateSaid, transcript);
    }
    return emit(event, ...args);
  };
  target[PATCHED] = true;
  return turns;
}
