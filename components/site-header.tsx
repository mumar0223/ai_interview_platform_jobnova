import { AudioLines } from "lucide-react";
import { ThemeToggle } from "@/components/theme-toggle";
import { Badge } from "@/components/ui/badge";

export function SiteHeader() {
  return (
    <header className="sticky top-0 z-40 w-full border-b bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/60">
      <div className="mx-auto flex h-14 w-full max-w-6xl items-center justify-between px-4">
        <div className="flex items-center gap-2.5">
          <span className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <AudioLines className="size-4" />
          </span>
          <span className="font-semibold tracking-tight">Jobnova</span>
          <Badge variant="secondary" className="hidden sm:inline-flex">
            Mock Interview
          </Badge>
        </div>
        <ThemeToggle />
      </div>
    </header>
  );
}
