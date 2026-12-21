"use client";

import {
  type FinalReport,
  GRADED_STAGES,
  type GradedStage,
  INTERVIEW_LANGUAGES,
  INTERVIEWER_STYLES,
  REPORT_VERDICTS,
  REVIEW_VERDICTS,
  SENIORITY_LEVELS,
  STAGE_INFO,
} from "@jobnova/shared";
import {
  ArrowLeft,
  Check,
  CircleAlert,
  Download,
  ExternalLink,
  Lightbulb,
  MessagesSquare,
  Plus,
  RotateCcw,
  ThumbsUp,
  Trash2,
  X,
} from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, use, useEffect, useRef } from "react";
import { browser } from "react-dom";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { gradeInterview, reachedRounds, regradeInterview } from "@/lib/grading-client";
import { type InterviewRecord, deleteInterview } from "@/lib/interview-db";
import { cn } from "@/lib/utils";
import { ConfirmDelete } from "./confirm-delete";
import { ROUND_COUNT, dateFormat, durationLabel, reportFileName, verdictBadgeVariant } from "./format";
import { useInterview } from "./use-interviews";

const STYLE_NAME: Record<keyof typeof INTERVIEWER_STYLES, string> = { friendly: "Friendly", neutral: "Neutral", tough: "Tough" };

/** Opens the browser's print dialog ("Save as PDF"), with the report's name as the file name. */
function downloadPdf(record: InterviewRecord) {
  const title = document.title;
  document.title = reportFileName(record);
  window.print();
  document.title = title;
}

/**
 * The grading page and the report. Right after an interview it shows the rounds being graded
 * and the detailed report being written; once done, the report itself. The top bar stays put
 * and the report scrolls in its own area.
 */
export function ReportView() {
  use(browser("Reports live in this browser's IndexedDB."));
  const { id } = useParams<{ id: string }>();
  const { loading, data: record } = useInterview(id);
  const router = useRouter();

  const reached = record ? reachedRounds(record) : [];
  const needsGrading = Boolean(record && !record.report && reached.length > 0);
  useEffect(() => {
    if (needsGrading) void gradeInterview(id);
  }, [id, needsGrading]);

  const done = record?.report?.status === "done";
  useAutoDownload(record, done);

  if (loading) return <ReportFallback />;
  if (!record) {
    return (
      <Message title="Report not found" description="It may have been deleted, or it was saved in a different browser.">
        <Button nativeButton={false} render={<Link href="/reports" />} variant="outline">
          <ArrowLeft data-icon="inline-start" /> All interviews
        </Button>
      </Message>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b print:hidden">
        <div className="mx-auto flex w-full max-w-4xl items-center justify-between gap-2 px-4 py-3">
          <Button nativeButton={false} render={<Link href="/reports" />} variant="ghost" size="sm">
            <ArrowLeft data-icon="inline-start" /> All interviews
          </Button>
          <div className="flex items-center gap-1">
            {done && (
              <Button size="sm" variant="outline" onClick={() => downloadPdf(record)}>
                <Download data-icon="inline-start" /> Download PDF
              </Button>
            )}
            <ConfirmDelete
              trigger={
                <Button variant="ghost" size="icon-sm" aria-label="Delete interview">
                  <Trash2 />
                </Button>
              }
              title="Delete this interview?"
              description="Its transcript and report will be removed from this browser. This can't be undone."
              onConfirm={async () => {
                await deleteInterview(record.id);
                toast.success("Interview deleted");
                router.push("/reports");
              }}
            />
          </div>
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-4 py-8 print:max-w-none print:p-0">
          {reached.length === 0 ? (
            <Message
              title="Too short to grade"
              description="The interview ended before you answered anything, so there's nothing to grade."
              inline
            >
              <Button nativeButton={false} render={<Link href="/" />}>
                <Plus data-icon="inline-start" /> Start a new interview
              </Button>
            </Message>
          ) : record.report?.status === "done" ? (
            <ReportBody record={record} report={record.report.report} overall={record.report.overall} verdict={record.report.verdict} />
          ) : (
            <GradingProgress record={record} reached={reached} />
          )}
        </div>
      </ScrollArea>
    </div>
  );
}

/** `?download=1` (from the list): print once the report is ready, then drop the parameter. */
function useAutoDownload(record: InterviewRecord | undefined, done: boolean) {
  const params = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const fired = useRef(false);
  const wanted = params.get("download") === "1";
  useEffect(() => {
    if (!wanted || !done || !record || fired.current) return;
    fired.current = true;
    // Let the report paint before the print dialog takes over.
    const t = setTimeout(() => {
      downloadPdf(record);
      router.replace(pathname);
    }, 300);
    return () => clearTimeout(t);
  }, [wanted, done, record, pathname, router]);
}

export function ReportFallback() {
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 px-4 py-8">
      <Skeleton className="h-40 w-full rounded-xl" />
      <Skeleton className="h-24 w-full rounded-xl" />
      <Skeleton className="h-24 w-full rounded-xl" />
    </div>
  );
}

function Message({ title, description, children, inline }: { title: string; description: string; children?: ReactNode; inline?: boolean }) {
  return (
    <div className={cn("flex flex-col items-center gap-3 px-4 text-center", inline ? "py-16" : "flex-1 justify-center")}>
      <p className="text-lg font-medium">{title}</p>
      <p className="max-w-md text-sm text-muted-foreground">{description}</p>
      {children}
    </div>
  );
}

// ---- Grading in progress -------------------------------------------------------------------

function GradingProgress({ record, reached }: { record: InterviewRecord; reached: GradedStage[] }) {
  const failed = record.report?.status === "failed" ? record.report.error : null;
  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-6 py-10">
      <div className="flex flex-col gap-1 text-center">
        <h1 className="text-2xl font-semibold tracking-tight">{failed ? "Couldn't finish your report" : "Grading your interview"}</h1>
        <p className="text-sm text-muted-foreground">
          {failed ? "Your interview is saved. Try again in a moment." : "This usually takes 15–30 seconds. You can leave this page; the report is saved here."}
        </p>
      </div>
      <ol className="flex flex-col gap-2 rounded-xl border bg-card p-4">
        {reached.map((stage) => {
          const result = record.rounds[stage];
          return (
            <Step key={stage} state={result?.status === "done" ? "done" : result?.status === "failed" ? "skipped" : "working"}>
              {STAGE_INFO[stage].label}
            </Step>
          );
        })}
        <Step state={failed ? "failed" : "working"}>Writing your detailed report</Step>
      </ol>
      {failed && (
        <Button className="w-fit self-center" onClick={() => void regradeInterview(record.id)}>
          <RotateCcw data-icon="inline-start" /> Try again
        </Button>
      )}
    </div>
  );
}

function Step({ state, children }: { state: "working" | "done" | "skipped" | "failed"; children: ReactNode }) {
  return (
    <li className="flex items-center gap-3 text-sm">
      <span className="flex size-5 items-center justify-center">
        {state === "working" && <Spinner className="size-4 text-muted-foreground" />}
        {state === "done" && <Check className="size-4" />}
        {state === "skipped" && <span className="size-1.5 rounded-full bg-muted-foreground" />}
        {state === "failed" && <X className="size-4 text-destructive" />}
      </span>
      <span className={cn(state === "done" ? "text-foreground" : "text-muted-foreground")}>{children}</span>
    </li>
  );
}

// ---- The report ----------------------------------------------------------------------------

function ReportBody({
  record,
  report,
  overall,
  verdict,
}: {
  record: InterviewRecord;
  report: FinalReport;
  overall: number;
  verdict: keyof typeof REPORT_VERDICTS;
}) {
  const { profile } = record;
  const byStage = new Map(report.rounds.map((r) => [r.stage, r]));
  const graded = report.rounds.length;
  const lastReviewed = record.submissions.filter((s) => s.review).at(-1);

  return (
    <article className="flex flex-col gap-6">
      {/* Summary */}
      <section className="flex flex-col gap-6 rounded-2xl border bg-card p-6 sm:flex-row sm:items-center print:break-inside-avoid">
        <div className="flex shrink-0 flex-col items-center justify-center rounded-xl border px-8 py-5">
          <span className="text-5xl font-semibold tracking-tight tabular-nums">{overall}</span>
          <span className="text-xs text-muted-foreground">out of 100</span>
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={verdictBadgeVariant(verdict)}>{REPORT_VERDICTS[verdict]}</Badge>
            {graded < ROUND_COUNT && (
              <span className="text-xs text-muted-foreground">
                Based on {graded} of {ROUND_COUNT} rounds{record.status !== "finished" ? " · you ended early" : ""}
              </span>
            )}
          </div>
          <h1 className="text-xl font-semibold tracking-tight text-balance">{report.headline}</h1>
          <p className="text-sm text-muted-foreground">
            {profile.name} · {profile.normalizedRole || profile.targetRole}
            {profile.seniority ? ` · ${SENIORITY_LEVELS[profile.seniority]}` : ""}
          </p>
          <p className="text-xs text-muted-foreground">
            {dateFormat.format(record.createdAt)} · {durationLabel(record)}
            {profile.style ? ` · ${STYLE_NAME[profile.style]} interviewer` : ""}
            {profile.language && profile.language !== "en" ? ` · in ${INTERVIEW_LANGUAGES[profile.language].label}` : ""}
          </p>
        </div>
      </section>

      {/* Scores per round */}
      <section className="grid gap-3 sm:grid-cols-2 print:break-inside-avoid">
        {GRADED_STAGES.map((stage) => {
          const round = byStage.get(stage);
          return (
            <div key={stage} className="flex flex-col gap-2 rounded-xl border bg-card p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">{STAGE_INFO[stage].label}</span>
                <span className="font-mono text-sm tabular-nums">{round ? `${round.score}/10` : "Not reached"}</span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div className="h-full rounded-full bg-foreground" style={{ width: `${(round?.score ?? 0) * 10}%` }} />
              </div>
            </div>
          );
        })}
      </section>

      {/* Highlights */}
      <section className="grid gap-3 sm:grid-cols-2 print:break-inside-avoid">
        <ListCard icon={ThumbsUp} title="What went well" items={report.topStrengths} />
        <ListCard icon={CircleAlert} title="What to improve" items={report.topImprovements} />
      </section>

      {/* Round details */}
      {report.rounds.map((round) => (
        <Section key={round.stage} title={STAGE_INFO[round.stage].label} aside={`${round.score}/10`}>
          <p className="text-sm leading-relaxed">{round.summary}</p>
          {round.stage === "coding" && report.coding && <p className="text-sm leading-relaxed">{report.coding}</p>}
          <div className="grid gap-4 sm:grid-cols-2">
            <Bullets title="Strengths" items={round.strengths} />
            <Bullets title="To improve" items={round.improvements} />
          </div>
          {round.stage === "coding" && record.problem && (
            <div className="flex flex-col gap-3 rounded-xl border p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">
                  {record.problem.id}. {record.problem.title}{" "}
                  <span className="font-normal text-muted-foreground">· {record.problem.difficulty}</span>
                </span>
                <a
                  href={record.problem.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:underline print:hidden"
                >
                  LeetCode <ExternalLink className="size-3" />
                </a>
              </div>
              {lastReviewed?.review ? (
                <>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    <Badge variant={lastReviewed.review.verdict === "correct" ? "default" : "outline"}>
                      {REVIEW_VERDICTS[lastReviewed.review.verdict]}
                    </Badge>
                    <span className="font-mono text-muted-foreground">
                      Time {lastReviewed.review.timeComplexity} · Space {lastReviewed.review.spaceComplexity}
                    </span>
                    <span className="text-muted-foreground">
                      {record.submissions.length} submission{record.submissions.length === 1 ? "" : "s"}
                    </span>
                  </div>
                  <pre className="max-h-80 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed print:max-h-none print:overflow-visible print:whitespace-pre-wrap">
                    {lastReviewed.code}
                  </pre>
                  {lastReviewed.review.issues.length > 0 && (
                    <ul className="flex flex-col gap-1.5 text-sm">
                      {lastReviewed.review.issues.map((issue, i) => (
                        <li key={i} className="flex gap-2">
                          <span className="shrink-0 text-xs text-muted-foreground uppercase">{issue.kind.replace("_", " ")}</span>
                          <span>{issue.detail}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {!lastReviewed.review.optimal && lastReviewed.review.optimalApproach && (
                    <p className="text-sm text-muted-foreground">Better approach: {lastReviewed.review.optimalApproach}</p>
                  )}
                </>
              ) : (
                <p className="text-sm text-muted-foreground">No code was submitted for review.</p>
              )}
            </div>
          )}
        </Section>
      ))}

      <Section title="Communication" icon={MessagesSquare}>
        <p className="text-sm leading-relaxed">{report.communication}</p>
      </Section>

      {report.nextSteps.length > 0 && (
        <Section title="What to practice next" icon={Lightbulb}>
          <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-sm">
            {report.nextSteps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
        </Section>
      )}

      <TranscriptSection record={record} />

      <p className="pb-4 text-center text-xs text-muted-foreground">
        Generated by Jobnova AI Mock Interview. Scores are a practice estimate, not a hiring decision.
      </p>
    </article>
  );
}

function Section({
  title,
  aside,
  icon: Icon,
  children,
}: {
  title: string;
  aside?: string;
  icon?: typeof ThumbsUp;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3 rounded-2xl border bg-card p-6 print:break-inside-avoid">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-semibold tracking-tight">
          {Icon && <Icon className="size-4 text-muted-foreground" />}
          {title}
        </h2>
        {aside && <span className="font-mono text-sm tabular-nums">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

function ListCard({ icon: Icon, title, items }: { icon: typeof ThumbsUp; title: string; items: string[] }) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-card p-4">
      <span className="flex items-center gap-2 text-sm font-medium">
        <Icon className="size-4 text-muted-foreground" /> {title}
      </span>
      <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm">
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

function Bullets({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-muted-foreground uppercase">{title}</span>
      <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

/** The full conversation, collapsed by default and left out of the PDF. */
function TranscriptSection({ record }: { record: InterviewRecord }) {
  if (!record.transcript.length) return null;
  return (
    <details className="group rounded-2xl border bg-card print:hidden">
      <summary className="cursor-pointer list-none p-6 font-semibold tracking-tight">
        Transcript <span className="text-sm font-normal text-muted-foreground">({record.transcript.length} messages)</span>
      </summary>
      <div className="flex flex-col gap-3 border-t p-6">
        {record.transcript.map((line) => (
          <div key={line.id} className="flex flex-col gap-0.5 text-sm">
            <span className="text-xs text-muted-foreground">{line.fromCandidate ? "You" : "Interviewer"}</span>
            <p className="leading-relaxed">{line.text}</p>
          </div>
        ))}
      </div>
    </details>
  );
}
