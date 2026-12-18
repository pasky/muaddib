import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { ballot, compare, parseScores, type Example } from "./lib.js";
import type { Arm, Seat } from "./plan.js";
import { humanGrades, mean, pairedDelta, summarize, vote } from "./stats.js";

const { values: { dir, blind, grades } } = parseArgs({ options: {
  dir: { type: "string" }, blind: { type: "boolean" }, grades: { type: "string" },
} });
if (!dir || (blind && grades)) throw new Error("Required: --dir PATH [--blind | --grades FILLED.txt]");
const root = dir;
const read = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
const { size, examples, seed }: { size: number; examples: Example[]; seed: string } = read("cases.json");
const { arms, judges, repeats, rubric }: { arms: Arm[]; judges: Seat[]; repeats: number; rubric: string } = read("manifest.json");
const label = (a: number) => `${arms[a].model} ${arms[a].reasoning} ${arms[a].variant}`;
const lines = [blind || grades ? rubric : `Judge order: ${judges.map(j => j.model).join(", ")}`];
const ballots = new Map<string, ReturnType<typeof ballot>>();
const times = arms.map((): number[] => []);
const costs = arms.map((): number[] => []);
const cases: number[][][][] = [];
const excluded: number[] = [];
const empty = arms.map(() => 0);
// Require the entire frozen set: never silently drop a hard case or a missing vote.
for (const [i, ex] of examples.entries()) {
  lines.push(`\n=== ${i < size ? "Case" : "Probe"} ${i + 1} (${ex.id.split("/")[1]}) ===`, ...ex.messages.map(m => m.text));
  const rounds: number[][][] = [];
  for (let r = 0; r < repeats; r++) {
    const id = `${i}-${r}`;
    const texts = arms.map((_, a) => {
      const call = read(`calls/${id}-a${a}.json`);
      if (i < size) {
        times[a].push(call.ms);
        costs[a].push(call.cost);
        if (!call.text) empty[a]++;
      }
      return call.text as string;
    });
    const human = ballot(texts, `${seed}:${id}:human`);
    lines.push(`\nTake ${r + 1}`);
    if (blind || grades) {
      ballots.set(id, human);
      lines.push(...human.options.map((text, k) => `${k + 1}. ${text || "[no reply]"}`), `Grades ${id}: `);
      continue;
    }
    const votes = judges.map((_, j) => vote(read(`calls/${id}-j${j}.json`), texts));
    if (votes.every(v => v !== undefined)) rounds.push(votes);
    for (const [a, text] of texts.entries()) {
      lines.push(`${human.indices[a] + 1}. ${label(a)} [${votes.map(v => v?.[a] ?? "–").join(",")}]: ${text || "[no reply]"}`);
    }
  }
  if (!blind && !grades && i < size) {
    if (rounds.length === repeats) cases.push(rounds);
    else excluded.push(i + 1);
  }
}
const save = (file: string, text: string) => writeFileSync(join(root, file), text + "\n", { mode: 0o600 });
if (grades) {
  const filled = humanGrades(lines.join("\n"), readFileSync(grades, "utf8"));
  const scored = new Map<number, number[][]>();
  for (const [id, raw] of filled) {
    const i = Number(id.split("-")[0]);
    const scores = parseScores(raw, ballots.get(id)!);
    if (i < size) scored.set(i, [...(scored.get(i) ?? []), scores]);
  }
  if (!scored.size) throw new Error("No sampled cases graded");
  const pairs = [...scored.values()];
  console.log(`Human ratings: ${pairs.length} cases, probes excluded. Mean and W/T/L vs current:`);
  for (const [a] of arms.entries()) {
    const grade = mean(pairs.map(rounds => mean(rounds.map(scores => scores[a]))));
    console.log(label(a), grade.toFixed(2), compare(pairs, a, 0));
  }
} else if (blind) {
  save("blind.txt", lines.join("\n"));
} else {
  save("answers.txt", lines.join("\n"));
  if (!cases.length) throw new Error("No cases with complete ballots");
  const pairs = cases.map(c => c.flat());
  const ref = arms[2].variant === "current" ? 0 : 1;
  const summary = [`${cases.length}/${size} cases × ${repeats} takes; ${examples.length - size} probes excluded. Judge columns: ${judges.map(j => j.model).join(", ")}`,
    `Cases omitted from all quality columns due to judge abstention: ${excluded.join(", ") || "none"}. Timing, costs and empty counts use all ${size} sampled cases.`,
    `0–3 means; hit = grade ≥2; miss = grade 0. Paired W/T/L. Neutral and By take vs ${label(ref)}; Δ ± 2 case SE vs current.`,
    `Arm\tAll\tJudges\tNo self\tNo lab\tHit\tMiss\tvs current\tvs ${arms[1].variant}\tNeutral\tBy take\tΔ ± 2 SE\tp50 s\tp90 s\t$/reply\tEmpty`];
  const fmt = (n: number) => Number.isFinite(n) ? n.toFixed(2) : "–";
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  const tally = (v?: { wins: number; ties: number; losses: number }) => v ? `${v.wins}/${v.ties}/${v.losses}` : "–";
  for (const [a, ms] of times.entries()) {
    const stats = summarize(cases, judges, arms, a, ref);
    const { delta, se } = pairedDelta(pairs, a, 0);
    const sorted = ms.sort((x, y) => x - y);
    const median = (sorted[Math.floor((ms.length - 1) / 2)] + sorted[Math.floor(ms.length / 2)]) / 2;
    summary.push([label(a), fmt(stats.mean), stats.perJudge.map(fmt).join("/"), fmt(stats.noSelf), fmt(stats.noLab), pct(stats.hits), pct(stats.misses),
      tally(compare(pairs, a, 0)), tally(compare(pairs, a, 1)), tally(stats.neutral), stats.byRepeat.map(tally).join(" "), `${fmt(delta)} ± ${fmt(2 * se)}`,
      fmt(median / 1000), fmt(sorted[Math.ceil(ms.length * 0.9) - 1] / 1000), mean(costs[a]).toFixed(4), empty[a]].join("\t"));
  }
  const files = readdirSync(join(root, "calls")).filter(f => f.endsWith(".json"));
  const total = files.reduce((s, f) => s + read(`calls/${f}`).cost, 0);
  summary.push(`Estimated total $${total.toFixed(2)} incl. probes, judges and ${files.filter(f => f.includes("-failed-")).length} recorded failures.`);
  save("summary.txt", summary.join("\n"));
  console.log(summary.join("\n"));
}
