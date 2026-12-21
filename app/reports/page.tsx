import type { Metadata } from "next";
import { Suspense } from "react";
import { ReportsList, ReportsListFallback } from "@/components/reports/reports-list";

export const metadata: Metadata = { title: "Past interviews · Jobnova" };

export default function ReportsPage() {
  return (
    <main className="flex min-h-0 flex-1 flex-col">
      <Suspense fallback={<ReportsListFallback />}>
        <ReportsList />
      </Suspense>
    </main>
  );
}
