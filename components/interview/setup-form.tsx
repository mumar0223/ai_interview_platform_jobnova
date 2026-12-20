"use client";

import { useState, type FormEvent } from "react";
import type { CandidateProfile } from "@jobnova/shared";

type Props = {
  busy: boolean;
  error: string | null;
  fieldErrors: Record<string, string>;
  onSubmit: (profile: CandidateProfile) => void;
};

export function SetupForm({ busy, error, fieldErrors, onSubmit }: Props) {
  const [name, setName] = useState("");
  const [targetRole, setTargetRole] = useState("");
  const [resume, setResume] = useState("");

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    onSubmit({ name, targetRole, resume: resume || undefined });
  }

  const input =
    "w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-sky-400";

  return (
    <form onSubmit={handleSubmit} className="flex w-full max-w-md flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold text-zinc-50">AI mock interview</h1>
        <p className="mt-1 text-sm text-zinc-400">
          A short voice interview: a self-introduction, then your past experience. Use headphones for the best result.
        </p>
      </div>

      <label className="flex flex-col gap-1 text-sm text-zinc-300">
        Your name
        <input className={input} value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required autoComplete="name" />
        {fieldErrors.name && <span className="text-xs text-rose-400">{fieldErrors.name}</span>}
      </label>

      <label className="flex flex-col gap-1 text-sm text-zinc-300">
        Role you&apos;re interviewing for
        <input
          className={input}
          value={targetRole}
          onChange={(e) => setTargetRole(e.target.value)}
          maxLength={120}
          required
          placeholder="e.g. Senior Backend Engineer"
        />
        {fieldErrors.targetRole && <span className="text-xs text-rose-400">{fieldErrors.targetRole}</span>}
      </label>

      <label className="flex flex-col gap-1 text-sm text-zinc-300">
        Resume highlights <span className="text-zinc-500">(optional)</span>
        <textarea
          className={`${input} min-h-28 resize-y`}
          value={resume}
          onChange={(e) => setResume(e.target.value)}
          maxLength={4000}
          placeholder="Current role, past companies, a project you're proud of…"
        />
        {fieldErrors.resume && <span className="text-xs text-rose-400">{fieldErrors.resume}</span>}
      </label>

      {error && <p className="rounded-lg bg-rose-500/10 px-3 py-2 text-sm text-rose-300">{error}</p>}

      <button
        type="submit"
        disabled={busy}
        className="rounded-lg bg-sky-500 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-sky-400 disabled:cursor-wait disabled:opacity-60"
      >
        {busy ? "Starting…" : "Start interview"}
      </button>
    </form>
  );
}
