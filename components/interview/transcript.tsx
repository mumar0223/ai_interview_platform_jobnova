"use client";

import { type CodingProblem, STAGE_INFO } from "@jobnova/shared";
import { useRoomContext } from "@livekit/components-react";
import { Code2, MessageSquareText, SendHorizontal } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { Timeline } from "./interview-timeline";
import { ProblemCard } from "./problem-card";

type Item =
  | { kind: "message"; id: string; at: number; fromCandidate: boolean; text: string }
  | { kind: "code"; id: string; at: number; text: string }
  | { kind: "stage"; id: string; at: number; label: string }
  | { kind: "problem"; id: string; at: number; problem: CodingProblem };

/** Live transcript plus interview events (round dividers, the coding problem, pasted code), in time order. */
export function Transcript({ timeline, codingActive }: { timeline: Timeline; codingActive: boolean }) {
  const room = useRoomContext();
  const [pasted, setPasted] = useState<{ id: string; at: number; text: string }[]>([]);
  const endRef = useRef<HTMLDivElement>(null);

  const items = useMemo<Item[]>(() => {
    const list: Item[] = timeline.segments.map((s) => ({ kind: "message", ...s }));
    for (const p of pasted) list.push({ kind: "code", ...p });
    timeline.stages.forEach((m, i) => {
      if (i > 0) list.push({ kind: "stage", id: `stage-${m.stage}`, at: m.at - 1, label: STAGE_INFO[m.stage].label });
    });
    if (timeline.problem) list.push({ kind: "problem", id: "problem", at: timeline.problem.at, problem: timeline.problem.problem });
    // Stable sort: equal times keep insertion order.
    return list.map((item, i) => ({ item, i })).sort((a, b) => a.item.at - b.item.at || a.i - b.i).map((x) => x.item);
  }, [timeline, pasted]);

  const last = items.at(-1);
  const scrollKey = `${items.length}:${last?.kind === "message" ? last.text.length : 0}`;
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [scrollKey]);

  async function sendCode(code: string) {
    try {
      await room.localParticipant.sendText(code, { topic: "lk.chat" });
      setPasted((prev) => [...prev, { id: `code-${prev.length}`, at: Date.now(), text: code }]);
    } catch {
      toast.error("Couldn't send your code", { description: "Check your connection and try again." });
    }
  }

  return (
    <Card className="flex max-h-[75vh] min-h-96 flex-col gap-0 py-0 lg:max-h-none">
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
            items.map((item) => <TimelineItem key={item.id} item={item} />)
          )}
          <div ref={endRef} />
        </div>
      </ScrollArea>
      {codingActive && <CodeComposer onSend={sendCode} />}
    </Card>
  );
}

function TimelineItem({ item }: { item: Item }) {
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
      return (
        <div className="flex flex-col items-end gap-1">
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <Code2 className="size-3" /> You shared code
          </span>
          <pre className="max-h-64 w-full overflow-auto rounded-xl border bg-muted p-3 font-mono text-xs leading-relaxed">
            {item.text}
          </pre>
        </div>
      );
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
          </p>
        </div>
      );
  }
}

/** Round 3 only: paste code so the interviewer can review the exact text. */
function CodeComposer({ onSend }: { onSend: (code: string) => Promise<void> }) {
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const text = code.trim();
    if (!text) return;
    setSending(true);
    await onSend(text);
    setSending(false);
    setCode("");
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2 border-t p-3">
      <Textarea
        value={code}
        onChange={(e) => setCode(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit();
        }}
        placeholder="Paste your code here for the interviewer to review…"
        className="max-h-40 min-h-20 font-mono text-xs"
        maxLength={8000}
      />
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">Ctrl + Enter to send</span>
        <Button type="submit" size="sm" disabled={sending || !code.trim()}>
          <SendHorizontal data-icon="inline-start" /> Send code
        </Button>
      </div>
    </form>
  );
}
