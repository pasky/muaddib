import { detectRefusalErrorSignal } from "../../src/agent/refusal-detection.js";
import { compare } from "./lib.js";
import type { Seat } from "./plan.js";

type Identity = Pick<Seat, "model" | "lab">;

export function vote(row: { scores?: number[]; error?: string }, replies: string[]): number[] | undefined {
  if (row.error && detectRefusalErrorSignal(row.error)) return undefined;
  if (!row.scores || row.scores.length !== replies.length) throw new Error("Missing judge scores");
  return row.scores.map((grade, i) => replies[i] ? grade : 0);
}

/** Check the entire blind sheet so scores cannot silently attach to a different ordering. */
export function humanGrades(template: string, filled: string): Map<string, string> {
  const grades = new Map<string, string>();
  const pattern = /^Grades (\d+-\d+):[ \t]*(.*)$/gm;
  const strip = (text: string) => text.replace(/\r\n/g, "\n").replace(pattern, "Grades $1:").trimEnd();
  if (strip(template) !== strip(filled)) throw new Error("Grading sheet does not match these replies");
  for (const [, id, raw] of filled.matchAll(pattern)) {
    if (raw.trim()) grades.set(id, raw.trim());
  }
  return grades;
}

export function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function pairedDelta(pairs: number[][][], a: number, ref: number) {
  const diffs = pairs.map(votes => mean(votes.map(scores => scores[a] - scores[ref])));
  const delta = mean(diffs);
  const se = Math.sqrt(mean(diffs.map(d => (d - delta) ** 2)) / (diffs.length - 1));
  return { delta, se };
}

/** Input axes: case, repetition, judge, arm. Do not count repeat generations as new conversations. */
export function summarize(cases: number[][][][], judges: Identity[], arms: Identity[], a: number, ref: number) {
  const perJudge = judges.map((_, j) => mean(cases.flatMap(rounds => rounds.map(r => r[j][a]))));
  const runs = cases.flatMap(rounds => rounds);
  const grades = runs.flatMap(r => r.map(scores => scores[a]));
  const pairs = cases.map(rounds => rounds.flat());
  const neutral = pairs.map(votes => votes.filter((_, n) => ![arms[a].lab, arms[ref].lab].includes(judges[n % judges.length].lab)));
  return {
    mean: mean(grades),
    perJudge,
    noSelf: mean(perJudge.filter((_, j) => judges[j].model !== arms[a].model)),
    noLab: mean(perJudge.filter((_, j) => judges[j].lab !== arms[a].lab)),
    hits: grades.filter(g => g >= 2).length / grades.length,
    misses: grades.filter(g => g === 0).length / grades.length,
    all: compare(pairs, a, ref),
    neutral: neutral[0].length ? compare(neutral, a, ref) : undefined,
    byRepeat: cases[0].map((_, r) => compare(cases.map(rounds => rounds[r]), a, ref)),
  };
}
