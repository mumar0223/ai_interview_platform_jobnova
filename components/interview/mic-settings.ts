import type { AudioCaptureOptions } from "livekit-client";

/** Phones and tablets (a touchscreen laptop is not one). */
function isMobile(): boolean {
  if (typeof navigator === "undefined") return false;
  const hint = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData?.mobile;
  if (typeof hint === "boolean") return hint;
  if (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent)) return true;
  // iPadOS reports itself as a Mac.
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

/**
 * Microphone settings copied from the reference app's recorder: one channel, and only the
 * browser's own echo cancellation, noise suppression and auto gain. LiveKit would also turn on
 * voice isolation, which the reference app doesn't use. On phones, echo cancellation and noise
 * suppression are off, as there: asking for them switches the phone into call mode.
 */
export function micCaptureOptions(): AudioCaptureOptions {
  if (isMobile()) {
    return {
      channelCount: { ideal: 1 },
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: true,
      voiceIsolation: false,
    };
  }
  return {
    channelCount: { exact: 1 },
    echoCancellation: { ideal: true },
    noiseSuppression: { ideal: true },
    autoGainControl: { ideal: true },
    voiceIsolation: false,
  };
}
