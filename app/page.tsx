import { InterviewApp } from "@/components/interview/interview-app";
import { ScrollArea } from "@/components/ui/scroll-area";

export default function Home() {
  return (
    <ScrollArea className="min-h-0 flex-1">
      <main className="mx-auto flex min-h-full w-full max-w-6xl flex-col px-4 py-8 sm:py-12">
        <InterviewApp />
      </main>
    </ScrollArea>
  );
}
