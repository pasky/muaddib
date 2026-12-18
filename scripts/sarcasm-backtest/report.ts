import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { ballot, compare, type Example } from "./lib.js";
import type { arms as planArms, judges as planJudges } from "./plan.js";
import { mean, summarize, vote } from "./stats.js";

const { values: { dir, blind } } = parseArgs({ options: { dir: { type: "string" }, blind: { type: "boolean" } } });
if (!dir) throw new Error("Required: --dir PATH [--blind]");
const root = dir;
const read = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
const { size, examples, seed }: { size: number; examples: Example[]; seed: string } = read("cases.json");
const { arms, judges, repeats, rubric }: { arms: typeof planArms; judges: typeof planJudges; repeats: number; rubric: string } = read("manifest.json");
const label = (a: number) => `${arms[a].model} ${arms[a].reasoning} ${arms[a].variant}`;
const lines = [blind ? rubric : `Judge order: ${judges.map(j => j.model).join(", ")}`];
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
    if (blind) {
      lines.push(...human.options.map((text, k) => `${k + 1}. ${text || "[no reply]"}`), `Grades ${id}: `);
      continue;
    }
    const votes = judges.map((_, j) => vote(read(`calls/${id}-j${j}.json`), texts));
    if (votes.every(v => v !== undefined)) rounds.push(votes);
    for (const [a, text] of texts.entries()) {
      lines.push(`${human.indices[a] + 1}. ${label(a)} [${votes.map(v => v?.[a] ?? "–").join(",")}]: ${text || "[no reply]"}`);
    }
  }
  if (!blind && i < size) {
    if (rounds.length === repeats) cases.push(rounds);
    else excluded.push(i + 1);
  }
}
const save = (file: string, text: string) => writeFileSync(join(root, file), text + "\n", { mode: 0o600 });
save(blind ? "blind.txt" : "answers.txt", lines.join("\n"));
if (!blind) {
  if (!cases.length) throw new Error("No cases with complete ballots");
  const summary = [`${cases.length}/${size} cases × ${repeats} takes; ${examples.length - size} probes excluded. Judge columns: ${judges.map(j => j.model).join(", ")}`,
    `Cases omitted from all quality columns due to judge abstention: ${excluded.join(", ") || "none"}. Timing, costs and empty counts use all ${size} sampled cases.`,
    "0–3 means; hit = grade ≥2; miss = grade 0. Paired W/T/L; neutral and by take vs light exclude both labs or split by generation, respectively.",
    "Arm\tAll\tJudges\tNo self\tNo lab\tHit\tMiss\tvs current\tvs light\tNeutral\tBy take\tp50 s\tp90 s\t$/reply\tEmpty"];
  const fmt = (n: number) => Number.isFinite(n) ? n.toFixed(2) : "–";
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  const tally = (v?: { wins: number; ties: number; losses: number }) => v ? `${v.wins}/${v.ties}/${v.losses}` : "–";
  for (const [a, ms] of times.entries()) {
    const stats = summarize(cases, judges, arms, a, 1);
    const sorted = ms.sort((x, y) => x - y);
    const median = (sorted[Math.floor((ms.length - 1) / 2)] + sorted[Math.floor(ms.length / 2)]) / 2;
    summary.push([label(a), fmt(stats.mean), stats.perJudge.map(fmt).join("/"), fmt(stats.noSelf), fmt(stats.noLab), pct(stats.hits), pct(stats.misses),
      tally(compare(cases.map(c => c.flat()), a, 0)), tally(stats.all), tally(stats.neutral), stats.byRepeat.map(tally).join(" "),
      fmt(median / 1000), fmt(sorted[Math.ceil(ms.length * 0.9) - 1] / 1000), mean(costs[a]).toFixed(4), empty[a]].join("\t"));
  }
  const files = readdirSync(join(root, "calls")).filter(f => f.endsWith(".json"));
  const total = files.reduce((s, f) => s + read(`calls/${f}`).cost, 0);
  summary.push(`Estimated total $${total.toFixed(2)} incl. probes, judges and ${files.filter(f => f.includes("-failed-")).length} recorded failures.`);
  save("summary.txt", summary.join("\n"));
  console.log(summary.join("\n"));
}
