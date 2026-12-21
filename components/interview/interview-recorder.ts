"use client";

import { GRADED_STAGES, type GradedStage, type SavedProfile } from "@jobnova/shared";
import { ROUND_SETTLE_MS, gradeRound } from "@/lib/grading-client";
import { type InterviewRecord, type SavedSubmission, putInterview, updateInterview } from "@/lib/interview-db";
import type { Submission } from "./code-submission";
import type { Timeline } from "./interview-timeline";

const SAVE_DELAY_MS = 500;

/**
 * Saves the interview to IndexedDB as it happens (stages, transcript, code and reviews), and
 * starts the quick grading of each round a few seconds after it ends, so the final report
 * only has to put it together.
 */
export class InterviewRecorder {
  readonly id: string;
  readonly #profile: SavedProfile;
  #started: Promise<void> | null = null;
  #latest: { timeline: Timeline; submissions: Submission[] } | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #saving: Promise<void> = Promise.resolve();
  #graded = new Set<GradedStage>();
  #roundTimers: ReturnType<typeof setTimeout>[] = [];

  constructor(id: string, profile: SavedProfile) {
    this.id = id;
    this.#profile = profile;
  }

  start(): Promise<void> {
    this.#started ??= putInterview({
      id: this.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: "live",
      profile: this.#profile,
      problem: null,
      stages: [],
      transcript: [],
      submissions: [],
      rounds: {},
    }).catch((error: unknown) => console.warn("couldn't save the interview", error));
    return this.#started;
  }

  update(timeline: Timeline, submissions: Submission[]): void {
    this.#latest = { timeline, submissions };
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#save(), SAVE_DELAY_MS);

    // Every stage before the current one is over: grade it once its last words have arrived.
    const reached = timeline.stages.map((s) => s.stage);
    for (const stage of GRADED_STAGES) {
      const i = reached.indexOf(stage);
      if (i === -1 || i === reached.length - 1 || this.#graded.has(stage)) continue;
      this.#graded.add(stage);
      this.#roundTimers.push(
        setTimeout(() => {
          void this.#save().then(() => gradeRound(this.id, stage));
        }, ROUND_SETTLE_MS),
      );
    }
  }

  /** Saves everything once more and marks how the call ended. */
  async finish(status: "finished" | "left"): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer);
    await this.#save();
    await updateInterview(this.id, (r) => ({ ...r, status, endedAt: Date.now() })).catch(() => undefined);
    // Rounds not graded yet are picked up by the report page.
    for (const t of this.#roundTimers) clearTimeout(t);
  }

  #save(): Promise<void> {
    this.#timer = null;
    const latest = this.#latest;
    if (!latest) return this.#saving;
    // One write at a time, in order.
    this.#saving = this.#saving.then(async () => {
      await this.start();
      const { timeline, submissions } = latest;
      const saved: SavedSubmission[] = submissions.map((s) => {
        const update = timeline.reviews[s.id];
        return {
          id: s.id,
          at: s.at,
          code: s.code,
          status: update?.status,
          review: update?.status === "done" ? update.review : undefined,
        };
      });
      await updateInterview(this.id, (r): InterviewRecord => ({
        ...r,
        problem: timeline.problem?.problem ?? r.problem,
        stages: timeline.stages,
        transcript: timeline.segments,
        submissions: saved,
      })).catch((error: unknown) => console.warn("couldn't save the interview", error));
    });
    return this.#saving;
  }
}
