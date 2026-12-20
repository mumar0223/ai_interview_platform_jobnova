import type { CodingProblem, Seniority } from "@jobnova/shared";

/**
 * Round 3 problem bank. Every slug was checked against LeetCode's API, so links are real
 * (a model asked to "pick a LeetCode problem" can invent URLs that don't exist).
 */
const BANK: CodingProblem[] = [
  p(1, "two-sum", "Two Sum", "Easy", ["Array", "Hash Table"]),
  p(20, "valid-parentheses", "Valid Parentheses", "Easy", ["Stack", "String"]),
  p(121, "best-time-to-buy-and-sell-stock", "Best Time to Buy and Sell Stock", "Easy", ["Array", "Greedy"]),
  p(242, "valid-anagram", "Valid Anagram", "Easy", ["Hash Table", "String"]),
  p(21, "merge-two-sorted-lists", "Merge Two Sorted Lists", "Easy", ["Linked List", "Recursion"]),
  p(70, "climbing-stairs", "Climbing Stairs", "Easy", ["Dynamic Programming"]),
  p(3, "longest-substring-without-repeating-characters", "Longest Substring Without Repeating Characters", "Medium", ["Sliding Window", "Hash Table"]),
  p(49, "group-anagrams", "Group Anagrams", "Medium", ["Hash Table", "Sorting"]),
  p(347, "top-k-frequent-elements", "Top K Frequent Elements", "Medium", ["Heap", "Hash Table"]),
  p(238, "product-of-array-except-self", "Product of Array Except Self", "Medium", ["Array", "Prefix Sum"]),
  p(200, "number-of-islands", "Number of Islands", "Medium", ["Graph", "DFS / BFS"]),
  p(56, "merge-intervals", "Merge Intervals", "Medium", ["Array", "Sorting"]),
  p(322, "coin-change", "Coin Change", "Medium", ["Dynamic Programming"]),
  p(207, "course-schedule", "Course Schedule", "Medium", ["Graph", "Topological Sort"]),
  p(146, "lru-cache", "LRU Cache", "Medium", ["Design", "Hash Table", "Linked List"]),
  p(15, "3sum", "3Sum", "Medium", ["Two Pointers", "Sorting"]),
  p(33, "search-in-rotated-sorted-array", "Search in Rotated Sorted Array", "Medium", ["Binary Search"]),
  p(42, "trapping-rain-water", "Trapping Rain Water", "Hard", ["Two Pointers", "Stack"]),
  p(23, "merge-k-sorted-lists", "Merge k Sorted Lists", "Hard", ["Heap", "Linked List"]),
  p(76, "minimum-window-substring", "Minimum Window Substring", "Hard", ["Sliding Window", "Hash Table"]),
  p(127, "word-ladder", "Word Ladder", "Hard", ["Graph", "BFS"]),
];

/** Which difficulties suit each experience level (first entry is weighted most). */
const DIFFICULTY_BY_LEVEL: Record<Seniority, CodingProblem["difficulty"][]> = {
  entry: ["Easy", "Easy", "Medium"],
  mid: ["Medium", "Medium", "Easy"],
  senior: ["Medium", "Medium", "Hard"],
  lead: ["Medium", "Hard", "Hard"],
};

export function pickProblem(seniority: Seniority | undefined, forcedSlug?: string): CodingProblem {
  const forced = forcedSlug ? BANK.find((q) => q.slug === forcedSlug) : undefined;
  if (forced) return forced;
  const weights = DIFFICULTY_BY_LEVEL[seniority ?? "mid"];
  const difficulty = weights[Math.floor(Math.random() * weights.length)] ?? "Medium";
  const pool = BANK.filter((q) => q.difficulty === difficulty);
  return pool[Math.floor(Math.random() * pool.length)] ?? BANK[0]!;
}

function p(id: number, slug: string, title: string, difficulty: CodingProblem["difficulty"], topics: string[]): CodingProblem {
  return { id, slug, title, difficulty, topics, url: `https://leetcode.com/problems/${slug}/` };
}
