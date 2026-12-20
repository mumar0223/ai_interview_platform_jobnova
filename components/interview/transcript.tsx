"use client";

import { useLocalParticipant, useTranscriptions } from "@livekit/components-react";
import { MessageSquareText } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";

/** Live transcript of both speakers, merged from LiveKit's transcription streams. */
export function Transcript() {
  const { localParticipant } = useLocalParticipant();
  const transcriptions = useTranscriptions();
  const endRef = useRef<HTMLDivElement>(null);

  const lines = useMemo(
    () =>
      [...transcriptions]
        .sort((a, b) => a.streamInfo.timestamp - b.streamInfo.timestamp)
        .filter((t) => t.text.trim())
        .map((t) => ({
          id: t.streamInfo.id,
          fromCandidate: t.participantInfo.identity === localParticipant.identity,
          text: t.text,
        })),
    [transcriptions, localParticipant.identity],
  );

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [lines]);

  return (
    <Card className="flex max-h-[70vh] min-h-80 flex-col gap-0 py-0 lg:max-h-none">
      <CardHeader className="border-b py-4">
        <CardTitle className="text-sm">Transcript</CardTitle>
      </CardHeader>
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-4 p-4">
          {lines.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-12 text-center text-sm text-muted-foreground">
              <MessageSquareText className="size-5" />
              The conversation will appear here.
            </div>
          ) : (
            lines.map((line) => (
              <div key={line.id} className={cn("flex flex-col gap-1", line.fromCandidate ? "items-end" : "items-start")}>
                <span className="text-xs text-muted-foreground">{line.fromCandidate ? "You" : "Interviewer"}</span>
                <p
                  className={cn(
                    "max-w-[90%] rounded-2xl px-3.5 py-2 text-sm leading-relaxed",
                    line.fromCandidate ? "rounded-br-sm bg-primary text-primary-foreground" : "rounded-bl-sm bg-muted",
                  )}
                >
                  {line.text}
                </p>
              </div>
            ))
          )}
          <div ref={endRef} />
        </div>
      </ScrollArea>
    </Card>
  );
}
