"use client";

import {
  type CandidateProfile,
  INTERVIEW_LANGUAGES,
  INTERVIEWER_STYLES,
  type InterviewLanguage,
  type InterviewerStyle,
  PACE_OPTIONS,
  SENIORITY_LEVELS,
  type Seniority,
} from "@jobnova/shared";
import { ArrowRight, Code2, Headphones, History, MessagesSquare, ScanFace, Terminal, UserRound } from "lucide-react";
import Link from "next/link";
import { type FormEvent, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { OptionMenu } from "./option-menu";

type Props = {
  busy: boolean;
  error: string | null;
  fieldErrors: Record<string, string>;
  onSubmit: (profile: CandidateProfile) => void;
};

const LANGUAGE_OPTIONS = Object.fromEntries(
  Object.entries(INTERVIEW_LANGUAGES).map(([key, { label }]) => [key, label]),
) as Record<InterviewLanguage, string>;

const ROUNDS = [
  { icon: UserRound, title: "Introduction", text: "A quick hello: who you are and what you work on.", time: "2 min" },
  { icon: MessagesSquare, title: "Round 1 · Past experience", text: "A deep dive on projects you've built.", time: "5 min" },
  { icon: Terminal, title: "Round 2 · Technical concepts", text: "Fundamentals and design questions for your role.", time: "5 min" },
  { icon: Code2, title: "Round 3 · Live coding", text: "Solve a LeetCode problem while sharing your screen.", time: "10 min" },
];

export function SetupForm({ busy, error, fieldErrors, onSubmit }: Props) {
  const [name, setName] = useState("");
  const [targetRole, setTargetRole] = useState("");
  const [seniority, setSeniority] = useState<Seniority | undefined>();
  const [pace, setPace] = useState<keyof typeof PACE_OPTIONS>("standard");
  const [style, setStyle] = useState<InterviewerStyle>("neutral");
  const [language, setLanguage] = useState<InterviewLanguage>("en");
  const [resume, setResume] = useState("");

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    onSubmit({ name, targetRole, seniority, pace, style, language, resume: resume || undefined });
  }

  return (
    <div className="grid flex-1 items-center gap-10 lg:grid-cols-[1fr_440px] lg:gap-16">
      <section className="flex flex-col gap-6">
        <Badge variant="outline" className="w-fit gap-1.5">
          <Code2 /> Mock coding interview
        </Badge>
        <div className="flex flex-col gap-3">
          <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
            Practice your next coding interview, out loud.
          </h1>
          <p className="max-w-xl text-lg text-muted-foreground text-pretty">
            A video call with an AI interviewer that listens, sees your camera and screen, follows up on what you
            say, and keeps the clock running like the real thing.
          </p>
        </div>
        <ol className="grid gap-3 sm:grid-cols-2">
          {ROUNDS.map(({ icon: Icon, title, text, time }) => (
            <li key={title} className="flex flex-col gap-1.5 rounded-xl border bg-card p-4">
              <div className="flex items-center justify-between">
                <Icon className="size-4 text-muted-foreground" />
                <span className="font-mono text-xs text-muted-foreground">{time}</span>
              </div>
              <span className="text-sm font-medium">{title}</span>
              <span className="text-sm text-muted-foreground">{text}</span>
            </li>
          ))}
        </ol>
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <ScanFace className="size-4" /> Your camera stays on throughout, and you&apos;ll share your screen in Round 3.
        </p>
        <Button nativeButton={false} render={<Link href="/reports" />} variant="outline" className="w-fit">
          <History data-icon="inline-start" /> Your past interviews and reports
        </Button>
      </section>

      <Card>
        <form onSubmit={handleSubmit} className="flex flex-col gap-6">
          <CardHeader>
            <CardTitle>Set up your interview</CardTitle>
            <CardDescription>For software engineering roles. The interviewer tailors questions to you.</CardDescription>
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

              <div className="grid gap-4 sm:grid-cols-2">
                <Field>
                  <FieldLabel>Experience level</FieldLabel>
                  <OptionMenu options={SENIORITY_LEVELS} value={seniority} onChange={setSeniority} placeholder="Select a level" />
                </Field>
                <Field>
                  <FieldLabel>Length</FieldLabel>
                  <OptionMenu options={PACE_OPTIONS} value={pace} onChange={setPace} placeholder="Select a length" />
                </Field>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <Field>
                  <FieldLabel>Interviewer style</FieldLabel>
                  <OptionMenu options={INTERVIEWER_STYLES} value={style} onChange={setStyle} placeholder="Select a style" />
                </Field>
                <Field>
                  <FieldLabel>Language</FieldLabel>
                  <OptionMenu options={LANGUAGE_OPTIONS} value={language} onChange={setLanguage} placeholder="Select a language" />
                </Field>
              </div>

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
              {busy ? "Checking your role…" : "Continue"}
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
