import { RoundGradeRequestSchema } from "@jobnova/shared";
import { gradeRound } from "@/lib/grading";

export const maxDuration = 60;

const noStore = { "Cache-Control": "no-store" };
/** A 10-minute round is well under this; anything bigger isn't from our UI. */
const MAX_BODY_BYTES = 200_000;

/** Quick notes and a score for one finished round (cheap lite model). */
export async function POST(request: Request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return Response.json({ error: "Request too large." }, { status: 413, headers: noStore });

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "Request body must be JSON." }, { status: 400, headers: noStore });
  }
  const parsed = RoundGradeRequestSchema.safeParse(body);
  if (!parsed.success) return Response.json({ error: "Invalid round." }, { status: 400, headers: noStore });

  try {
    const notes = await gradeRound(parsed.data);
    return Response.json({ notes }, { headers: noStore });
  } catch (error) {
    console.error("[grade/round] failed:", error instanceof Error ? error.message : error);
    return Response.json({ error: "Couldn't grade this round." }, { status: 502, headers: noStore });
  }
}
