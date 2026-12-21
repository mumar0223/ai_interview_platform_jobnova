import { AudioLines, History } from "lucide-react";
import Link from "next/link";
import { ThemeToggle } from "@/components/theme-toggle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export function SiteHeader() {
  return (
    <header className="z-40 w-full shrink-0 border-b bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/60 print:hidden">
      <div className="mx-auto flex h-14 w-full max-w-6xl items-center justify-between px-4">
        <Link href="/" className="flex items-center gap-2.5">
          <span className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <AudioLines className="size-4" />
          </span>
          <span className="font-semibold tracking-tight">Jobnova</span>
          <Badge variant="secondary" className="hidden sm:inline-flex">
            Mock Interview
          </Badge>
        </Link>
        <div className="flex items-center gap-1">
          <Button nativeButton={false} render={<Link href="/reports" />} variant="ghost" size="sm">
            <History data-icon="inline-start" /> Past interviews
          </Button>
          <ThemeToggle />
        </div>
      </div>
    </header>
  );
}
