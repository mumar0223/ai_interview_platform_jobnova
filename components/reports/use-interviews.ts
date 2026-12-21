"use client";

import { useEffect, useState } from "react";
import { type InterviewRecord, getInterview, listInterviews, subscribeInterviews } from "@/lib/interview-db";

type Loaded<T> = { loading: true; data?: undefined } | { loading: false; data: T };

/** All saved interviews, newest first, kept up to date (also across tabs). */
export function useInterviewList(): Loaded<InterviewRecord[]> {
  const [state, setState] = useState<Loaded<InterviewRecord[]>>({ loading: true });
  useEffect(() => {
    let alive = true;
    const load = () =>
      listInterviews()
        .then((data) => alive && setState({ loading: false, data }))
        .catch(() => alive && setState({ loading: false, data: [] }));
    void load();
    const unsubscribe = subscribeInterviews(() => void load());
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);
  return state;
}

/** One saved interview, re-read whenever it changes (for example when grading finishes). */
export function useInterview(id: string): Loaded<InterviewRecord | undefined> {
  const [state, setState] = useState<Loaded<InterviewRecord | undefined>>({ loading: true });
  useEffect(() => {
    let alive = true;
    const load = () =>
      getInterview(id)
        .then((data) => alive && setState({ loading: false, data }))
        .catch(() => alive && setState({ loading: false, data: undefined }));
    void load();
    const unsubscribe = subscribeInterviews((changed) => {
      if (changed === id || changed === "*") void load();
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [id]);
  return state;
}
