"use client";

import { REPORT_VERDICTS, SENIORITY_LEVELS } from "@jobnova/shared";
import { ArrowRight, Download, FileText, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { use } from "react";
import { browser } from "react-dom";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { type InterviewRecord, clearInterviews, deleteInterview } from "@/lib/interview-db";
import { ConfirmDelete } from "./confirm-delete";
import { dateFormat, durationLabel, statusLabel, verdictBadgeVariant } from "./format";
import { useInterviewList } from "./use-interviews";

/** Past interviews saved in this browser, newest first. Only the list scrolls. */
export function ReportsList() {
  use(browser("Saved interviews live in this browser's IndexedDB."));
  const { loading, data } = useInterviewList();

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col gap-4 px-4 pt-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight">Past interviews</h1>
          <p className="text-sm text-muted-foreground">Reports are saved only in this browser. Your resume is never saved.</p>
        </div>
        <div className="flex items-center gap-2">
          {data && data.length > 0 && (
            <ConfirmDelete
              trigger={
                <Button variant="ghost" size="sm">
                  <Trash2 data-icon="inline-start" /> Clear all
                </Button>
              }
              title="Delete all interviews?"
              description="Every saved transcript and report in this browser will be removed. This can't be undone."
              confirmLabel="Delete all"
              onConfirm={async () => {
                await clearInterviews();
                toast.success("All interviews deleted");
              }}
            />
          )}
          <Button nativeButton={false} render={<Link href="/" />} size="sm">
            <Plus data-icon="inline-start" /> New interview
          </Button>
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1 rounded-xl border">
        <div className="flex flex-col divide-y">
          {loading ? (
            Array.from({ length: 3 }, (_, i) => (
              <div key={i} className="flex items-center gap-4 p-4">
                <Skeleton className="size-12 rounded-lg" />
                <div className="flex flex-1 flex-col gap-2">
                  <Skeleton className="h-4 w-48" />
                  <Skeleton className="h-3 w-72" />
                </div>
              </div>
            ))
          ) : data.length === 0 ? (
            <EmptyState />
          ) : (
            data.map((record) => <ReportRow key={record.id} record={record} />)
          )}
        </div>
      </ScrollArea>
      <div className="h-4 shrink-0" />
    </div>
  );
}

export function ReportsListFallback() {
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 px-4 pt-8">
      <Skeleton className="h-8 w-56" />
      <Skeleton className="h-64 w-full rounded-xl" />
    </div>
  );
}

function EmptyState() {
  return (
    <div className="flex flex-col items-center gap-3 px-4 py-16 text-center">
      <FileText className="size-6 text-muted-foreground" />
      <div className="flex flex-col gap-1">
        <p className="font-medium">No interviews yet</p>
        <p className="text-sm text-muted-foreground">Finish a mock interview and its report will show up here.</p>
      </div>
      <Button nativeButton={false} render={<Link href="/" />} size="sm">
        Start an interview <ArrowRight data-icon="inline-end" />
      </Button>
    </div>
  );
}

function ReportRow({ record }: { record: InterviewRecord }) {
  const report = record.report?.status === "done" ? record.report : null;
  const role = record.profile.normalizedRole || record.profile.targetRole;
  const href = `/reports/${record.id}`;

  return (
    <div className="flex items-center gap-4 p-4 transition-colors hover:bg-muted/50">
      <Link href={href} className="flex min-w-0 flex-1 items-center gap-4">
        <div className="flex size-12 shrink-0 flex-col items-center justify-center rounded-lg border bg-card">
          <span className="text-base leading-none font-semibold tabular-nums">{report ? report.overall : "–"}</span>
          <span className="text-[10px] text-muted-foreground">/100</span>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate font-medium">{role}</span>
            {report ? (
              <Badge variant={verdictBadgeVariant(report.verdict)}>{REPORT_VERDICTS[report.verdict]}</Badge>
            ) : (
              <Badge variant="outline">{statusLabel(record)}</Badge>
            )}
          </div>
          <p className="truncate text-xs text-muted-foreground">
            {dateFormat.format(record.createdAt)} · {durationLabel(record)}
            {record.profile.seniority ? ` · ${SENIORITY_LEVELS[record.profile.seniority]}` : ""}
            {record.problem ? ` · ${record.problem.title}` : ""}
          </p>
        </div>
      </Link>
      <div className="flex shrink-0 items-center gap-1">
        {report && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button nativeButton={false} render={<Link href={`${href}?download=1`} />} variant="ghost" size="icon" aria-label="Download PDF" />
              }
            >
              <Download />
            </TooltipTrigger>
            <TooltipContent>Download PDF</TooltipContent>
          </Tooltip>
        )}
        <ConfirmDelete
          trigger={
            <Button variant="ghost" size="icon" aria-label="Delete interview">
              <Trash2 />
            </Button>
          }
          title="Delete this interview?"
          description="Its transcript and report will be removed from this browser. This can't be undone."
          onConfirm={async () => {
            await deleteInterview(record.id);
            toast.success("Interview deleted");
          }}
        />
      </div>
    </div>
  );
}
