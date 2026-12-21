"use client";

import { type CodingProblem, STAGE_INFO, SUBMISSION_ID_ATTRIBUTE, TOPICS } from "@jobnova/shared";
import { useRoomContext } from "@livekit/components-react";
import { MessageSquareText } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { CodeComposer, CodeSubmissionCard, type Submission } from "./code-submission";
import type { Timeline } from "./interview-timeline";
import { ProblemCard } from "./problem-card";

type Item =
  | { kind: "message"; id: string; at: number; fromCandidate: boolean; text: string; cut?: boolean }
  | { kind: "code"; id: string; at: number; submission: Submission }
  | { kind: "stage"; id: string; at: number; label: string }
  | { kind: "problem"; id: string; at: number; problem: CodingProblem };

/** Live transcript plus interview events (round dividers, the coding problem, submitted code), in time order. */
export function Transcript({
  timeline,
  codingActive,
  submissions,
  onSubmitted,
}: {
  timeline: Timeline;
  codingActive: boolean;
  submissions: Submission[];
  onSubmitted: (submission: Submission) => void;
}) {
  const room = useRoomContext();
  const endRef = useRef<HTMLDivElement>(null);

  const items = useMemo<Item[]>(() => {
    const list: Item[] = timeline.segments.map((s) => ({ kind: "message", ...s }));
    for (const s of submissions) list.push({ kind: "code", id: s.id, at: s.at, submission: s });
    timeline.stages.forEach((m, i) => {
      if (i > 0) list.push({ kind: "stage", id: `stage-${m.stage}`, at: m.at - 1, label: STAGE_INFO[m.stage].label });
    });
    if (timeline.problem) list.push({ kind: "problem", id: "problem", at: timeline.problem.at, problem: timeline.problem.problem });
    // Stable sort: equal times keep insertion order.
    return list.map((item, i) => ({ item, i })).sort((a, b) => a.item.at - b.item.at || a.i - b.i).map((x) => x.item);
  }, [timeline, submissions]);

  // One review at a time: wait until the interviewer has answered the last submission.
  const last = submissions.at(-1);
  const lastStatus = last ? timeline.reviews[last.id]?.status : undefined;
  const reviewBusy = Boolean(last) && (lastStatus === undefined || lastStatus === "reviewing");

  const lastItem = items.at(-1);
  const scrollKey = `${items.length}:${lastItem?.kind === "message" ? lastItem.text.length : 0}:${lastStatus ?? ""}`;
  useEffect(() => {
    // Scroll only the transcript's own viewport; scrollIntoView would also scroll the page.
    const viewport = endRef.current?.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
    viewport?.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" });
  }, [scrollKey]);

  async function submitCode(code: string): Promise<boolean> {
    const id = crypto.randomUUID();
    try {
      await room.localParticipant.sendText(code, {
        topic: TOPICS.codeSubmission,
        attributes: { [SUBMISSION_ID_ATTRIBUTE]: id },
      });
      onSubmitted({ id, at: Date.now(), code });
      return true;
    } catch {
      toast.error("Couldn't submit your code", { description: "Check your connection and try again." });
      return false;
    }
  }

  return (
    <Card className="flex h-[42dvh] shrink-0 flex-col gap-0 py-0 lg:h-auto lg:w-[380px] xl:w-[420px]">
      <CardHeader className="border-b py-4">
        <CardTitle className="text-sm">Transcript</CardTitle>
      </CardHeader>
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-4 p-4">
          {items.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-12 text-center text-sm text-muted-foreground">
              <MessageSquareText className="size-5" />
              The conversation will appear here.
            </div>
          ) : (
            items.map((item) => <TimelineItem key={item.id} item={item} timeline={timeline} />)
          )}
          <div ref={endRef} />
        </div>
      </ScrollArea>
      {codingActive && <CodeComposer onSubmit={submitCode} busy={reviewBusy} />}
    </Card>
  );
}

function TimelineItem({ item, timeline }: { item: Item; timeline: Timeline }) {
  switch (item.kind) {
    case "stage":
      return (
        <div className="flex items-center gap-3 py-1 text-xs text-muted-foreground">
          <span className="h-px flex-1 bg-border" />
          {item.label}
          <span className="h-px flex-1 bg-border" />
        </div>
      );
    case "problem":
      return <ProblemCard problem={item.problem} />;
    case "code":
      return <CodeSubmissionCard submission={item.submission} review={timeline.reviews[item.id]} />;
    case "message":
      return (
        <div className={cn("flex flex-col gap-1", item.fromCandidate ? "items-end" : "items-start")}>
          <span className="text-xs text-muted-foreground">{item.fromCandidate ? "You" : "Interviewer"}</span>
          <p
            className={cn(
              "max-w-[90%] rounded-2xl px-3.5 py-2 text-sm leading-relaxed",
              item.fromCandidate ? "rounded-br-sm bg-primary text-primary-foreground" : "rounded-bl-sm bg-muted",
            )}
          >
            {item.text}
            {item.cut && <span className="text-muted-foreground"> —</span>}
          </p>
        </div>
      );
  }
}
