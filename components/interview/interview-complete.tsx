import { CircleCheck, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";

export function InterviewComplete({ name, finished, onRestart }: { name: string; finished: boolean; onRestart: () => void }) {
  return (
    <div className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center">
      <Card>
        <CardHeader className="items-center text-center">
          <CircleCheck className="mx-auto mb-2 size-8" />
          <CardTitle>{finished ? `Nice work, ${name.split(" ")[0]}` : "Interview ended"}</CardTitle>
          <CardDescription>
            {finished
              ? "You completed all three rounds. Take a moment to note what went well and what you'd do differently."
              : "You left before the end. You can start a new interview whenever you're ready."}
          </CardDescription>
        </CardHeader>
        <CardFooter className="justify-center">
          <Button onClick={onRestart}>
            <RotateCcw data-icon="inline-start" /> Start a new interview
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
}
