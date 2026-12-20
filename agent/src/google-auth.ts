import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "./config.ts";

/**
 * The LiveKit Google plugin authenticates to Vertex AI with Google's Application Default
 * Credentials, which read a key file from GOOGLE_APPLICATION_CREDENTIALS (or use the
 * attached service account on Cloud Run). The sample app keeps the service account as
 * GOOGLE_CLIENT_EMAIL + GOOGLE_PRIVATE_KEY instead, so this writes those two values to a
 * user-only temp file and points GOOGLE_APPLICATION_CREDENTIALS at it.
 */
export function ensureGoogleCredentials(google: AgentConfig["google"]): void {
  if (google.credentialsFile) return;
  if (!google.clientEmail || !google.privateKey) return; // config validation already rejects this

  const id = createHash("sha256").update(google.clientEmail).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `jobnova-agent-vertex-${id}.json`);
  const key = {
    type: "service_account",
    project_id: google.project,
    client_email: google.clientEmail,
    private_key: google.privateKey.replace(/\\n/g, "\n"),
    token_uri: "https://oauth2.googleapis.com/token",
  };
  writeFileSync(file, JSON.stringify(key), { mode: 0o600 });
  process.env.GOOGLE_APPLICATION_CREDENTIALS = file;
}
