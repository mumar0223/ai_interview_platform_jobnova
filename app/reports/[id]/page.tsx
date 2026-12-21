import type { Metadata } from "next";
import { Suspense } from "react";
import { ReportFallback, ReportView } from "@/components/reports/report-view";

export const metadata: Metadata = { title: "Interview report · Jobnova" };

/** The report is read from this browser's IndexedDB, so it renders only in the browser. */
export default function ReportPage() {
  return (
    <main className="flex min-h-0 flex-1 flex-col">
      <Suspense fallback={<ReportFallback />}>
        <ReportView />
      </Suspense>
    </main>
  );
}
