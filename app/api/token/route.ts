import { AGENT_NAME, CandidateProfileSchema } from "@jobnova/shared";
import { AccessToken, RoomAgentDispatch, RoomConfiguration } from "livekit-server-sdk";

export type ConnectionDetails = {
  serverUrl: string;
  roomName: string;
  participantName: string;
  participantToken: string;
};

const noStore = { "Cache-Control": "no-store" };

/**
 * Creates a fresh interview room and a token for the candidate. The token's room
 * configuration dispatches the interviewer agent with the candidate profile as metadata,
 * so the agent joins as soon as the candidate connects.
 */
export async function POST(request: Request) {
  const { LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET } = process.env;
  if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
    return Response.json({ error: "The server is missing its LiveKit configuration." }, { status: 500, headers: noStore });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Request body must be JSON." }, { status: 400, headers: noStore });
  }

  const parsed = CandidateProfileSchema.safeParse(body);
  if (!parsed.success) {
    const fieldErrors = Object.fromEntries(parsed.error.issues.map((i) => [i.path.join("."), i.message]));
    return Response.json({ error: "Please check the form.", fieldErrors }, { status: 400, headers: noStore });
  }
  const candidate = parsed.data;

  const roomName = `interview-${crypto.randomUUID()}`;
  const token = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
    identity: `candidate-${crypto.randomUUID().slice(0, 8)}`,
    name: candidate.name,
    ttl: "15m",
  });
  token.addGrant({
    room: roomName,
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  });
  token.roomConfig = new RoomConfiguration({
    agents: [new RoomAgentDispatch({ agentName: AGENT_NAME, metadata: JSON.stringify(candidate) })],
  });

  const details: ConnectionDetails = {
    serverUrl: LIVEKIT_URL,
    roomName,
    participantName: candidate.name,
    participantToken: await token.toJwt(),
  };
  return Response.json(details, { headers: noStore });
}
