import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { extract, sample, type Example } from "./lib.js";

const string = { type: "string" } as const;
const { values } = parseArgs({ options: {
  logs: string, dir: string, from: string, to: string, size: string, cap: string, seed: string,
  arc: { ...string, multiple: true }, probe: { ...string, multiple: true },
} });
const { logs, dir, from, to, arc: arcs, probe: probes = [], seed = "sarcasm-v1" } = values;
const size = Number(values.size ?? 40);
const cap = Number(values.cap ?? Math.ceil(0.6 * size));
if (!logs || !dir || !arcs || !from || !to || from > to || ![size, cap].every(n => Number.isSafeInteger(n) && n > 0)) {
  throw new Error("Required: --logs PATH --dir PATH --from YYYY-MM-DD --to YYYY-MM-DD --arc SERVER#CHANNEL [--arc ...] [--size N --cap N --seed S --probe relative/log/path]");
}
const pool: Example[] = [];
for (const day of readdirSync(logs).filter(d => /^\d{4}-\d\d-\d\d$/.test(d) && d >= from && d <= to)) {
  for (const arc of readdirSync(join(logs, day)).filter(a => arcs.includes(a))) {
    for (const file of readdirSync(join(logs, day, arc))) {
      if (!/^\d\d-\d\d-\d\d-(?!proactive-|event-).*\.log$/.test(file)) continue;
      const id = join(day, arc, file);
      if (statSync(join(logs, id)).size > 2_000_000) continue;
      const ex = extract(readFileSync(join(logs, id), "utf8"), id);
      if (ex) pool.push(ex);
    }
  }
}
const pinned = probes.map(id => {
  const ex = pool.find(e => e.id === id);
  if (!ex) throw new Error(`Not an eligible probe: ${id}`);
  return ex;
});
const examples = sample(pool.filter(e => !pinned.includes(e)), seed, size, cap);
if (examples.length < size) throw new Error(`Only ${examples.length}/${size} cases available after filtering ${pool.length} eligible logs`);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const dataset = { seed, from, to, arcs, cap, eligible: pool.length, size, examples: [...examples, ...pinned] };
writeFileSync(join(dir, "cases.json"), JSON.stringify(dataset, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log(`Eligible: ${pool.length}; selected: ${size} + ${pinned.length} probes. Review ${dir}/cases.json before sending.`);
for (const arc of arcs) console.log(arc, examples.filter(e => e.id.split("/")[1] === arc).length);
