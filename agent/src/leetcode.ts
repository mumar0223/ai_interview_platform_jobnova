import type { CodingProblem } from "@jobnova/shared";

export type ProblemStatement = {
  /** The problem description as plain text (examples and constraints included). */
  text: string;
  /** LeetCode's sample inputs, one value per line. */
  exampleTestcases: string;
};

const QUERY = `query statement($titleSlug: String!) { question(titleSlug: $titleSlug) { content exampleTestcases } }`;
const MAX_STATEMENT_CHARS = 6000;
const cache = new Map<string, Promise<ProblemStatement | null>>();

/**
 * Fetches the problem statement from LeetCode's public GraphQL API (no key needed), so the
 * code reviewer judges against the real problem and constraints. Cached per problem; returns
 * null if LeetCode is slow or unreachable (the reviewer then works from the title alone).
 */
export function fetchProblemStatement(problem: CodingProblem): Promise<ProblemStatement | null> {
  let pending = cache.get(problem.slug);
  if (!pending) {
    pending = load(problem.slug);
    cache.set(problem.slug, pending);
    // Don't keep a failure forever: the next caller tries again.
    void pending.then((v) => v ?? cache.delete(problem.slug));
  }
  return pending;
}

async function load(slug: string): Promise<ProblemStatement | null> {
  try {
    const res = await fetch("https://leetcode.com/graphql", {
      method: "POST",
      signal: AbortSignal.timeout(6000),
      headers: {
        "Content-Type": "application/json",
        Referer: `https://leetcode.com/problems/${slug}/`,
        "User-Agent": "Mozilla/5.0 (compatible; JobnovaMockInterview/1.0)",
      },
      body: JSON.stringify({ query: QUERY, variables: { titleSlug: slug } }),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { question?: { content?: string | null; exampleTestcases?: string | null } } };
    const q = body.data?.question;
    if (!q?.content) return null;
    return {
      text: htmlToText(q.content).slice(0, MAX_STATEMENT_CHARS),
      exampleTestcases: (q.exampleTestcases ?? "").slice(0, 2000),
    };
  } catch {
    return null;
  }
}

/** LeetCode's statement is simple HTML: paragraphs, lists, <pre> examples, <sup> exponents. */
export function htmlToText(html: string): string {
  return html
    .replace(/<sup>(.*?)<\/sup>/gi, "^$1")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|pre|ul|ol|li|h\d)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
