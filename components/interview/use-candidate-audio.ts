"use client";

import { MIC_AUDIO, MIC_FINAL, type TurnState, encodeMicPacket } from "@jobnova/shared";
import type { Room } from "livekit-client";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";

const RATE = MIC_AUDIO.sampleRate;
/** Audio from this long before a detected cut-in goes with it, so Gemini hears "wait…" from the start. */
const BARGE_IN_LEAD_MS = 700;
/** A turn that opens this soon after a cut-in was detected was opened by it. */
const BARGE_IN_WINDOW_MS = 3000;
/** Recent audio kept for that. */
const RECENT_MS = 2000;
/** How long "Done" waits for the recorder's last partial piece. */
const FLUSH_WAIT_MS = 150;
/**
 * Pieces still waiting to go out on a slow connection (2 s of audio). Beyond that new ones are
 * dropped: a growing backlog would hold up everything else sent on the call (Done, code).
 */
const MAX_PENDING = 50;
const DEV = process.env.NODE_ENV === "development";
/** Development: the last this many seconds sent to the interviewer can be downloaded. */
const DEV_KEEP_SEC = 20;

/**
 * The reference app's recorder worklet: no resampling (the 16 kHz AudioContext does that), no
 * gain, no gate. It only collects samples into 40 ms pieces and, on "flush", sends what it has.
 */
const WORKLET = `
class RawPcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.size = options.processorOptions.size;
    this.buffer = new Float32Array(this.size);
    this.index = 0;
    this.port.onmessage = (event) => {
      if (event.data && event.data.type === "flush") {
        this.port.postMessage({ type: "flushed", buffer: this.buffer.slice(0, this.index) });
        this.index = 0;
      }
    };
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      this.buffer[this.index++] = channel[i];
      if (this.index >= this.size) {
        this.port.postMessage({ type: "chunk", buffer: this.buffer.slice(0) });
        this.index = 0;
      }
    }
    return true;
  }
}
registerProcessor("jobnova-raw-pcm", RawPcmProcessor);
`;

/** Float samples to 16-bit PCM, as the reference app converts them. */
function toPcm16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]!));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

/** Only for browsers that can't record into a 16 kHz AudioContext: averages down to 16 kHz. */
class Downsampler {
  readonly #ratio: number;
  #pos = 0;
  #sum = 0;
  #count = 0;
  constructor(fromRate: number) {
    this.#ratio = fromRate / RATE;
  }
  push(input: Float32Array): Float32Array {
    const out: number[] = [];
    for (let i = 0; i < input.length; i++) {
      this.#sum += input[i]!;
      this.#count++;
      if (++this.#pos >= this.#ratio) {
        out.push(this.#sum / this.#count);
        this.#pos -= this.#ratio;
        this.#sum = 0;
        this.#count = 0;
      }
    }
    return Float32Array.from(out);
  }
}

type Recorder = { context: AudioContext; node: AudioWorkletNode; rate: number };

/** Mic → AudioContext (16 kHz if the browser allows) → worklet → 40 ms pieces. */
async function startRecorder(mic: MediaStreamTrack, sampleRate?: number): Promise<Recorder> {
  const context = sampleRate ? new AudioContext({ sampleRate }) : new AudioContext();
  try {
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
    try {
      await context.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    const source = context.createMediaStreamSource(new MediaStream([mic]));
    const node = new AudioWorkletNode(context, "jobnova-raw-pcm", {
      processorOptions: { size: Math.round(MIC_AUDIO.chunkSamples * (context.sampleRate / RATE)) },
    });
    // The graph has to reach a destination to keep running: a silent one, so nothing plays.
    const silent = context.createGain();
    silent.gain.value = 0;
    source.connect(node);
    node.connect(silent);
    silent.connect(context.createMediaStreamDestination());
    if (context.state === "suspended") await context.resume().catch(() => {});
    return { context, node, rate: context.sampleRate };
  } catch (error) {
    void context.close().catch(() => {});
    throw error;
  }
}

function wavBlob(pieces: Int16Array[]): Blob {
  const bytes = pieces.reduce((n, p) => n + p.byteLength, 0);
  const header = new DataView(new ArrayBuffer(44));
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) header.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, "RIFF");
  header.setUint32(4, 36 + bytes, true);
  text(8, "WAVEfmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, RATE, true);
  header.setUint32(28, RATE * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  text(36, "data");
  header.setUint32(40, bytes, true);
  return new Blob([header.buffer, ...pieces.map((p) => p.slice().buffer)], { type: "audio/wav" });
}

export type CandidateAudio = {
  /** Sends the rest of the current answer, marked as its last piece. Call right before "Done". */
  finishTurn: () => Promise<void>;
  /** "Done" didn't reach the interviewer: keep sending this answer. */
  resumeTurn: () => void;
  /** The browser heard the candidate cut in at `at` (Date.now()); their turn is about to open. */
  bargeIn: (at: number) => void;
  /** The interviewer didn't take the cut-in. */
  bargeInIgnored: () => void;
  /** Development only: downloads the last 20 s sent to the interviewer as a WAV file. */
  downloadRecording: () => boolean;
};

/**
 * Records the candidate's mic the way the reference app does and sends it to the interviewer
 * agent, which passes it to Gemini unchanged: 16 kHz mono 16-bit PCM in 40 ms pieces, from the
 * mic track the call publishes (so the browser's own echo cancellation, noise suppression and
 * auto gain apply, nothing else). Unlike the reference app's hold-to-talk, the call decides when:
 * pieces go out only while the candidate has the floor (`turn`), tagged with that turn, never
 * while their mic is muted. `finishTurn` sends the last partial piece before "Done".
 */
export function useCandidateAudio({
  room,
  agentIdentity,
  mic,
  muted,
  turn,
}: {
  room: Room;
  agentIdentity: string | null;
  mic: MediaStreamTrack | undefined;
  muted: boolean;
  turn: TurnState | null;
}): CandidateAudio {
  const agentRef = useRef(agentIdentity);
  const mutedRef = useRef(muted);
  /** The turn whose audio is going out now, if any. */
  const sendingRef = useRef<number | null>(null);
  /** The turn whose last piece was sent (Done). */
  const finishedRef = useRef<number | null>(null);
  const recentRef = useRef<{ at: number; pcm: Int16Array }[]>([]);
  const devRef = useRef<{ pieces: Int16Array[]; samples: number }>({ pieces: [], samples: 0 });
  const bargeInAtRef = useRef(0);
  const recorderRef = useRef<Recorder | null>(null);
  const flushRef = useRef<((pcm: Int16Array) => void) | null>(null);
  const warnedRef = useRef(false);
  const pendingRef = useRef(0);
  const slowWarnedRef = useRef(false);

  useEffect(() => {
    agentRef.current = agentIdentity;
  }, [agentIdentity]);
  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  const send = useCallback(
    (seq: number, flags: number, pcm: Int16Array) => {
      const agent = agentRef.current;
      if (!agent) return;
      if (pendingRef.current >= MAX_PENDING && !(flags & MIC_FINAL)) {
        if (!slowWarnedRef.current) {
          slowWarnedRef.current = true;
          console.warn("[mic] the connection is too slow for the audio; dropping some");
          toast.warning("Your connection is slow", {
            description: "The interviewer may miss parts of what you say. A wired or stronger connection helps.",
            duration: 8000,
          });
        }
        return;
      }
      pendingRef.current++;
      room.localParticipant
        .publishData(encodeMicPacket(seq, flags, pcm), { reliable: true, topic: MIC_AUDIO.topic, destinationIdentities: [agent] })
        .catch((error: unknown) => {
          if (warnedRef.current) return;
          warnedRef.current = true;
          console.warn("[mic] couldn't send audio to the interviewer", error);
        })
        .finally(() => {
          pendingRef.current--;
        });
      if (DEV && pcm.length) {
        const dev = devRef.current;
        dev.pieces.push(pcm);
        dev.samples += pcm.length;
        while (dev.samples > DEV_KEEP_SEC * RATE && dev.pieces.length > 1) dev.samples -= dev.pieces.shift()!.length;
      }
    },
    [room],
  );

  // Start sending when the candidate's turn opens; a turn opened by their cut-in starts from just
  // before it, so Gemini hears the whole "wait…".
  const owner = turn?.owner;
  const seq = turn?.seq;
  useEffect(() => {
    if (owner !== "candidate" || seq === undefined) {
      sendingRef.current = null;
      return;
    }
    if (sendingRef.current === seq || finishedRef.current === seq) return;
    sendingRef.current = seq;
    const recorder = recorderRef.current;
    if (recorder?.context.state === "suspended") void recorder.context.resume().catch(() => {});
    const at = bargeInAtRef.current;
    bargeInAtRef.current = 0;
    if (at && Date.now() - at < BARGE_IN_WINDOW_MS && !mutedRef.current) {
      for (const piece of recentRef.current) if (piece.at >= at - BARGE_IN_LEAD_MS) send(seq, 0, piece.pcm);
    }
  }, [owner, seq, send]);

  useEffect(() => {
    if (!mic) return;
    let stopped = false;
    let recorder: Recorder | null = null;

    void (async () => {
      try {
        recorder = await startRecorder(mic, RATE);
      } catch (error) {
        // Firefox can't record into an AudioContext at another rate than the mic's.
        console.warn("[mic] recording at 16 kHz failed; converting from the mic's own rate", error);
        recorder = await startRecorder(mic);
      }
      if (stopped) {
        void recorder.context.close().catch(() => {});
        return;
      }
      const down = recorder.rate === RATE ? null : new Downsampler(recorder.rate);
      recorder.node.port.onmessage = (event: MessageEvent<{ type: string; buffer: Float32Array }>) => {
        const pcm = toPcm16(down ? down.push(event.data.buffer) : event.data.buffer);
        if (event.data.type === "flushed") {
          const resolve = flushRef.current;
          flushRef.current = null;
          resolve?.(pcm);
          return;
        }
        const now = Date.now();
        const recent = recentRef.current;
        recent.push({ at: now, pcm });
        while (recent.length && now - recent[0]!.at > RECENT_MS) recent.shift();
        const turnSeq = sendingRef.current;
        if (turnSeq !== null && !mutedRef.current) send(turnSeq, 0, pcm);
      };
      recorderRef.current = recorder;
    })().catch((error: unknown) => console.error("[mic] couldn't start recording for the interviewer", error));

    return () => {
      stopped = true;
      if (recorderRef.current === recorder) recorderRef.current = null;
      flushRef.current?.(new Int16Array(0));
      flushRef.current = null;
      if (recorder) void recorder.context.close().catch(() => {});
    };
  }, [mic, send]);

  const finishTurn = useCallback(async () => {
    const turnSeq = sendingRef.current;
    if (turnSeq === null) return;
    const node = recorderRef.current?.node;
    const last = node
      ? await new Promise<Int16Array>((resolve) => {
          const done = (pcm: Int16Array) => {
            clearTimeout(timer);
            resolve(pcm);
          };
          const timer = setTimeout(() => {
            if (flushRef.current === done) flushRef.current = null;
            resolve(new Int16Array(0));
          }, FLUSH_WAIT_MS);
          flushRef.current = done;
          node.port.postMessage({ type: "flush" });
        })
      : new Int16Array(0);
    sendingRef.current = null;
    finishedRef.current = turnSeq;
    send(turnSeq, MIC_FINAL, mutedRef.current ? new Int16Array(0) : last);
  }, [send]);

  const resumeTurn = useCallback(() => {
    if (finishedRef.current === null || sendingRef.current !== null) return;
    sendingRef.current = finishedRef.current;
    finishedRef.current = null;
  }, []);

  return useMemo(
    () => ({
      finishTurn,
      resumeTurn,
      bargeIn: (at: number) => {
        bargeInAtRef.current = at;
      },
      bargeInIgnored: () => {
        bargeInAtRef.current = 0;
      },
      downloadRecording: () => {
        const pieces = devRef.current.pieces;
        if (!DEV || pieces.length === 0) return false;
        const url = URL.createObjectURL(wavBlob(pieces));
        const link = document.createElement("a");
        link.href = url;
        link.download = "jobnova-mic-16khz.wav";
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        return true;
      },
    }),
    [finishTurn, resumeTurn],
  );
}
