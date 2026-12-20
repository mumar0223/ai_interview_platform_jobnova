import { AGENT_NAME, CandidateProfileSchema, type DispatchMetadata } from "@jobnova/shared";
import { AccessToken, RoomAgentDispatch, RoomConfiguration } from "livekit-server-sdk";
import { checkRole } from "@/lib/role-check";

export type ConnectionDetails = {
  serverUrl: string;
  roomName: string;
  participantName: string;
  participantToken: string;
  normalizedRole: string;
};

const noStore = { "Cache-Control": "no-store" };

/**
 * Checks the role is a software engineering role, then creates a fresh interview room and a
 * token for the candidate. The token's room configuration dispatches the interviewer agent
 * with the candidate profile as metadata, so the agent joins as soon as the candidate connects.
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

  const role = await checkRole(candidate.targetRole);
  if (!role.allowed) {
    return Response.json(
      {
        error: "This mock interview is for software engineering roles only.",
        fieldErrors: {
          targetRole: `"${candidate.targetRole}" isn't a software engineering role. This is a coding interview, so try a role like Backend Engineer, SDE II or Android Developer.`,
        },
      },
      { status: 422, headers: noStore },
    );
  }

  const metadata: DispatchMetadata = { ...candidate, normalizedRole: role.normalizedRole };
  const roomName = `interview-${crypto.randomUUID()}`;
  const token = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
    identity: `candidate-${crypto.randomUUID().slice(0, 8)}`,
    name: candidate.name,
    ttl: "40m",
  });
  token.addGrant({
    room: roomName,
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  });
  token.roomConfig = new RoomConfiguration({
    agents: [new RoomAgentDispatch({ agentName: AGENT_NAME, metadata: JSON.stringify(metadata) })],
  });

  const details: ConnectionDetails = {
    serverUrl: LIVEKIT_URL,
    roomName,
    participantName: candidate.name,
    participantToken: await token.toJwt(),
    normalizedRole: role.normalizedRole,
  };
  return Response.json(details, { headers: noStore });
}
