import type { CodingProblem } from "@jobnova/shared";
import { Code2, ExternalLink, MonitorUp } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

/** Round 3 problem, shown inline in the transcript like a link the interviewer pasted in chat. */
export function ProblemCard({ problem }: { problem: CodingProblem }) {
  return (
    <div className="flex w-full flex-col gap-3 rounded-xl border bg-card p-4">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Code2 className="size-3.5" /> Coding problem
      </div>
      <div className="flex flex-col gap-1.5">
        <p className="font-medium">
          {problem.id}. {problem.title}
        </p>
        <div className="flex flex-wrap gap-1.5">
          <Badge variant={problem.difficulty === "Easy" ? "secondary" : "outline"}>{problem.difficulty}</Badge>
          {problem.topics.map((t) => (
            <Badge key={t} variant="ghost" className="text-muted-foreground">
              {t}
            </Badge>
          ))}
        </div>
      </div>
      <Button
        nativeButton={false}
        render={<a href={problem.url} target="_blank" rel="noopener noreferrer" />}
        variant="default"
        size="sm"
        className="w-fit"
      >
        Open on LeetCode <ExternalLink data-icon="inline-end" />
      </Button>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <MonitorUp className="size-3.5 shrink-0" /> Click “Share screen” so your interviewer can follow along. When
        you&apos;re done, paste your code below and submit it for review.
      </p>
    </div>
  );
}
