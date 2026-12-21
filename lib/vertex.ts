import "server-only";
import { GoogleAuth } from "google-auth-library";

let auth: GoogleAuth | null = null;
function getAuth(): GoogleAuth {
  auth ??= new GoogleAuth({
    credentials: {
      client_email: process.env.GOOGLE_CLIENT_EMAIL,
      private_key: (process.env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"),
    },
    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
  });
  return auth;
}

export type GenerateJsonOptions = {
  model: string;
  location: string;
  system: string;
  prompt: string;
  /** Vertex response schema (OpenAPI subset, upper-case types). */
  responseSchema: object;
  thinking: { thinkingBudget: number } | { thinkingLevel: "LOW" | "MEDIUM" | "HIGH" };
  maxOutputTokens: number;
  timeoutMs: number;
};

/** One generateContent call on Vertex AI with structured JSON output. Returns the parsed JSON. */
export async function generateJson(opts: GenerateJsonOptions): Promise<unknown> {
  const project = process.env.GOOGLE_VERTEX_PROJECT;
  if (!project || !process.env.GOOGLE_CLIENT_EMAIL || !process.env.GOOGLE_PRIVATE_KEY) {
    throw new Error("Vertex credentials are not configured");
  }
  const host = opts.location === "global" ? "aiplatform.googleapis.com" : `${opts.location}-aiplatform.googleapis.com`;
  const url = `https://${host}/v1/projects/${project}/locations/${opts.location}/publishers/google/models/${opts.model}:generateContent`;

  const token = await getAuth().getAccessToken();
  const res = await fetch(url, {
    method: "POST",
    signal: AbortSignal.timeout(opts.timeoutMs),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: opts.system }] },
      contents: [{ role: "user", parts: [{ text: opts.prompt }] }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: opts.maxOutputTokens,
        thinkingConfig: opts.thinking,
        responseMimeType: "application/json",
        responseSchema: opts.responseSchema,
      },
    }),
  });
  if (!res.ok) throw new Error(`Vertex returned ${res.status}`);
  const body = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  };
  const candidate = body.candidates?.[0];
  const text = candidate?.content?.parts?.filter((p) => !p.thought).map((p) => p.text ?? "").join("") ?? "";
  if (!text) throw new Error(`Vertex returned no text (${candidate?.finishReason ?? "no candidate"})`);
  return JSON.parse(text);
}

/** Retries once if the first attempt fails (Vertex sometimes returns 429/500 or stalls). */
export async function withRetry<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (first) {
    console.warn("[vertex] retrying after:", first instanceof Error ? first.message : first);
    return run();
  }
}
