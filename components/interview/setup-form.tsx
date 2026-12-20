"use client";

import { type CandidateProfile, SENIORITY_LEVELS, type Seniority } from "@jobnova/shared";
import { ArrowRight, Briefcase, ChevronDown, Clock, Headphones, MessageSquareText, Video } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";

type Props = {
  busy: boolean;
  error: string | null;
  fieldErrors: Record<string, string>;
  onSubmit: (profile: CandidateProfile) => void;
};

const HIGHLIGHTS = [
  { icon: Video, title: "Talking avatar", text: "A real-time interviewer that listens and replies by voice." },
  { icon: MessageSquareText, title: "Two stages", text: "Self-introduction first, then a deep dive on your past experience." },
  { icon: Clock, title: "About 10 minutes", text: "Interrupt any time, just like a real conversation." },
];

export function SetupForm({ busy, error, fieldErrors, onSubmit }: Props) {
  const [name, setName] = useState("");
  const [targetRole, setTargetRole] = useState("");
  const [seniority, setSeniority] = useState<Seniority | undefined>();
  const [resume, setResume] = useState("");

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    onSubmit({ name, targetRole, seniority, resume: resume || undefined });
  }

  return (
    <div className="grid flex-1 items-center gap-10 lg:grid-cols-[1fr_440px] lg:gap-16">
      <section className="flex flex-col gap-6">
        <Badge variant="outline" className="w-fit gap-1.5">
          <Briefcase /> AI mock interview
        </Badge>
        <div className="flex flex-col gap-3">
          <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
            Practice your next interview, out loud.
          </h1>
          <p className="max-w-xl text-lg text-muted-foreground text-pretty">
            Talk with an AI interviewer that responds in real time, follows up on what you say, and keeps the
            conversation moving.
          </p>
        </div>
        <ul className="grid gap-4 sm:grid-cols-3 lg:grid-cols-1 xl:grid-cols-3">
          {HIGHLIGHTS.map(({ icon: Icon, title, text }) => (
            <li key={title} className="flex flex-col gap-1.5 rounded-xl border bg-card p-4">
              <Icon className="size-4 text-muted-foreground" />
              <span className="text-sm font-medium">{title}</span>
              <span className="text-sm text-muted-foreground">{text}</span>
            </li>
          ))}
        </ul>
      </section>

      <Card>
        <form onSubmit={handleSubmit} className="flex flex-col gap-6">
          <CardHeader>
            <CardTitle>Set up your interview</CardTitle>
            <CardDescription>The interviewer uses this to tailor its questions.</CardDescription>
          </CardHeader>
          <CardContent>
            <FieldGroup>
              <Field data-invalid={Boolean(fieldErrors.name) || undefined}>
                <FieldLabel htmlFor="name">Your name</FieldLabel>
                <Input
                  id="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={80}
                  required
                  autoComplete="name"
                  placeholder="Priya Sharma"
                  aria-invalid={Boolean(fieldErrors.name) || undefined}
                />
                <FieldError>{fieldErrors.name}</FieldError>
              </Field>

              <Field data-invalid={Boolean(fieldErrors.targetRole) || undefined}>
                <FieldLabel htmlFor="role">Role</FieldLabel>
                <Input
                  id="role"
                  value={targetRole}
                  onChange={(e) => setTargetRole(e.target.value)}
                  maxLength={120}
                  required
                  placeholder="Senior Backend Engineer"
                  aria-invalid={Boolean(fieldErrors.targetRole) || undefined}
                />
                <FieldError>{fieldErrors.targetRole}</FieldError>
              </Field>

              <Field>
                <FieldLabel>Experience level</FieldLabel>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={<Button variant="outline" className="w-full justify-between font-normal" />}
                  >
                    <span className={seniority ? undefined : "text-muted-foreground"}>
                      {seniority ? SENIORITY_LEVELS[seniority] : "Select a level"}
                    </span>
                    <ChevronDown className="text-muted-foreground" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-(--anchor-width)">
                    <DropdownMenuRadioGroup value={seniority ?? ""} onValueChange={(v) => setSeniority(v as Seniority)}>
                      {Object.entries(SENIORITY_LEVELS).map(([value, label]) => (
                        <DropdownMenuRadioItem key={value} value={value}>
                          {label}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              </Field>

              <Field data-invalid={Boolean(fieldErrors.resume) || undefined}>
                <FieldLabel htmlFor="resume">Resume highlights</FieldLabel>
                <Textarea
                  id="resume"
                  value={resume}
                  onChange={(e) => setResume(e.target.value)}
                  maxLength={4000}
                  className="min-h-24"
                  placeholder="Current role, past companies, a project you're proud of…"
                  aria-invalid={Boolean(fieldErrors.resume) || undefined}
                />
                <FieldDescription>Optional. Helps the interviewer ask about your real work.</FieldDescription>
                <FieldError>{fieldErrors.resume}</FieldError>
              </Field>
            </FieldGroup>
          </CardContent>
          <CardFooter className="flex-col items-stretch gap-3">
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <Button type="submit" size="lg" disabled={busy}>
              {busy ? <Spinner /> : null}
              {busy ? "Starting…" : "Start interview"}
              {busy ? null : <ArrowRight data-icon="inline-end" />}
            </Button>
            <p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
              <Headphones className="size-3.5" /> Headphones give the best experience.
            </p>
          </CardFooter>
        </form>
      </Card>
    </div>
  );
}
