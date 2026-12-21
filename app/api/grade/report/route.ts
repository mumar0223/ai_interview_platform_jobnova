import { ReportRequestSchema } from "@jobnova/shared";
import { writeReport } from "@/lib/grading";

export const maxDuration = 120;

const noStore = { "Cache-Control": "no-store" };
/** A full 23-minute interview with code is well under this. */
const MAX_BODY_BYTES = 600_000;

/** The detailed final report (Gemini Flash), from the saved transcript, round notes and code reviews. */
export async function POST(request: Request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return Response.json({ error: "Request too large." }, { status: 413, headers: noStore });

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "Request body must be JSON." }, { status: 400, headers: noStore });
  }
  const parsed = ReportRequestSchema.safeParse(body);
  if (!parsed.success) return Response.json({ error: "Invalid interview data." }, { status: 400, headers: noStore });
  if (!parsed.data.rounds.some((r) => r.transcript.length > 0)) {
    return Response.json({ error: "There's nothing to grade yet." }, { status: 422, headers: noStore });
  }

  try {
    const report = await writeReport(parsed.data);
    return Response.json({ report }, { headers: noStore });
  } catch (error) {
    console.error("[grade/report] failed:", error instanceof Error ? error.message : error);
    return Response.json({ error: "Couldn't write the report." }, { status: 502, headers: noStore });
  }
}
