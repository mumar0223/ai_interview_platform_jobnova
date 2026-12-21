"use client";

import { BargeInDetector, RPC_BARGE_IN } from "@jobnova/shared";
import type { Room } from "livekit-client";
import { useEffect, useRef } from "react";

const FRAME_MS = 20;
/** The interviewer's last words are still echoing back this long after it stops. */
const TAIL_MS = 600;
/** After a barge-in, don't send another for this long. */
const COOLDOWN_MS = 1500;

function levelDb(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (let i = 0; i < buffer.length; i++) sum += buffer[i]! * buffer[i]!;
  const rms = Math.sqrt(sum / buffer.length);
  return rms > 0 ? 20 * Math.log10(rms) : -120;
}

/**
 * Lets the candidate cut in while the interviewer talks, without the interviewer's own voice (from
 * their speakers) or steady room noise doing the same. While the interviewer has the floor, the
 * mic is off toward the AI; this compares the echo-cancelled mic with what the interviewer is
 * playing, learns how much of it leaks back, and calls the agent only for a clear spike above
 * that, like "wait, wait".
 */
export function useBargeIn({
  room,
  agentIdentity,
  mic,
  interviewer,
  interviewerSpeaking,
  onBargeIn,
  onIgnored,
}: {
  room: Room;
  agentIdentity: string | null;
  mic: MediaStreamTrack | undefined;
  interviewer: MediaStreamTrack | undefined;
  /** The interviewer has the floor and is talking. */
  interviewerSpeaking: boolean;
  /** A cut-in was detected at `at` (Date.now()), just before the interviewer is asked to stop. */
  onBargeIn?: (at: number) => void;
  /** The interviewer didn't take it (it was saying a line that can't be interrupted). */
  onIgnored?: () => void;
}) {
  const speakingRef = useRef(interviewerSpeaking);
  const stoppedAtRef = useRef(0);
  const agentRef = useRef(agentIdentity);
  const callbacksRef = useRef({ onBargeIn, onIgnored });

  useEffect(() => {
    if (speakingRef.current && !interviewerSpeaking) stoppedAtRef.current = Date.now();
    speakingRef.current = interviewerSpeaking;
  }, [interviewerSpeaking]);
  useEffect(() => {
    agentRef.current = agentIdentity;
  }, [agentIdentity]);
  useEffect(() => {
    callbacksRef.current = { onBargeIn, onIgnored };
  }, [onBargeIn, onIgnored]);

  useEffect(() => {
    if (!mic || !interviewer) return;
    const context = new AudioContext();
    const analyser = (track: MediaStreamTrack) => {
      const node = context.createAnalyser();
      node.fftSize = 1024;
      context.createMediaStreamSource(new MediaStream([track])).connect(node);
      return node;
    };
    const micNode = analyser(mic);
    const farNode = analyser(interviewer);
    const micBuf = new Float32Array(micNode.fftSize);
    const farBuf = new Float32Array(farNode.fftSize);
    const detector = new BargeInDetector({ marginDb: Number(process.env.NEXT_PUBLIC_BARGE_IN_DB) || 10 });
    let lastSent = 0;

    const timer = setInterval(() => {
      if (context.state === "suspended") void context.resume();
      const now = Date.now();
      const listening = speakingRef.current || now - stoppedAtRef.current < TAIL_MS;
      const hit = detector.push(now, levelDb(micNode, micBuf), levelDb(farNode, farBuf), FRAME_MS, listening);
      const agent = agentRef.current;
      if (hit && agent && now - lastSent > COOLDOWN_MS) {
        lastSent = now;
        callbacksRef.current.onBargeIn?.(now);
        room.localParticipant
          .performRpc({ destinationIdentity: agent, method: RPC_BARGE_IN, payload: "" })
          .then((result) => {
            if (result !== "ok") callbacksRef.current.onIgnored?.();
          })
          .catch(() => callbacksRef.current.onIgnored?.());
      }
    }, FRAME_MS);

    return () => {
      clearInterval(timer);
      void context.close();
    };
  }, [room, mic, interviewer]);
}
