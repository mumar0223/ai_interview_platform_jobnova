"use client";

import { type CodeReviewUpdate, MAX_CODE_CHARS, REVIEW_VERDICTS, type ReviewVerdict } from "@jobnova/shared";
import { CircleAlert, CircleCheck, CircleDashed, CircleX, Code2, SendHorizontal } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";

export type Submission = { id: string; at: number; code: string };

const VERDICT_ICON: Record<ReviewVerdict, typeof CircleCheck> = {
  correct: CircleCheck,
  partially_correct: CircleAlert,
  incorrect: CircleX,
  incomplete: CircleDashed,
  not_code: CircleX,
};

/**
 * Code the candidate submitted, with the review summary under it: verdict, complexity and how
 * many issues were found. The interviewer has the details and talks them through.
 */
export function CodeSubmissionCard({ submission, review }: { submission: Submission; review?: CodeReviewUpdate }) {
  return (
    <div className="flex flex-col items-end gap-1">
      <span className="flex items-center gap-1 text-xs text-muted-foreground">
        <Code2 className="size-3" /> You submitted code
      </span>
      <div className="w-full overflow-hidden rounded-xl border bg-card">
        <pre className="max-h-64 overflow-auto bg-muted p-3 font-mono text-xs leading-relaxed">{submission.code}</pre>
        <div className="border-t px-3 py-2.5 text-xs" aria-live="polite">
          <ReviewStatus review={review} />
        </div>
      </div>
    </div>
  );
}

function ReviewStatus({ review }: { review?: CodeReviewUpdate }) {
  if (!review || review.status === "reviewing") {
    return (
      <span className="flex items-center gap-2 text-muted-foreground">
        <Spinner className="size-3.5" /> Your interviewer is reading your code…
      </span>
    );
  }
  if (review.status === "rejected") return <span className="text-destructive">{review.reason}</span>;
  if (review.status === "failed") {
    return <span className="text-muted-foreground">The review didn&apos;t go through. Walk your interviewer through your code instead.</span>;
  }
  const Icon = VERDICT_ICON[review.verdict];
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <Badge variant={review.verdict === "correct" ? "default" : "outline"} className="gap-1">
        <Icon /> {REVIEW_VERDICTS[review.verdict]}
      </Badge>
      <span className="font-mono text-muted-foreground">
        Time {review.timeComplexity} · Space {review.spaceComplexity}
      </span>
      <span className="text-muted-foreground">
        {review.issueCount === 0 ? "No issues found" : `${review.issueCount} issue${review.issueCount === 1 ? "" : "s"} found`}
      </span>
    </div>
  );
}

/** Round 3 only: paste code and submit it so the interviewer reviews the exact text. */
export function CodeComposer({ onSubmit, busy }: { onSubmit: (code: string) => Promise<boolean>; busy: boolean }) {
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);
  const disabled = sending || busy || !code.trim();

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const text = code.trim();
    if (!text || busy) return;
    setSending(true);
    const sent = await onSubmit(text);
    setSending(false);
    if (sent) setCode("");
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2 border-t p-3">
      <Textarea
        value={code}
        onChange={(e) => setCode(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit();
        }}
        placeholder="Paste your solution here when you're ready for feedback…"
        className="max-h-40 min-h-20 font-mono text-xs"
        maxLength={MAX_CODE_CHARS}
        aria-label="Your code"
      />
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">{busy ? "Reviewing your last submission…" : "Ctrl + Enter to submit"}</span>
        <Button type="submit" size="sm" disabled={disabled}>
          {sending ? <Spinner data-icon="inline-start" /> : <SendHorizontal data-icon="inline-start" />}
          Submit for review
        </Button>
      </div>
    </form>
  );
}
