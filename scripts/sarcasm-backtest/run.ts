import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import type { Context } from "@earendil-works/pi-ai";

import { extractThinking, responseText, stripResponsePrefixes } from "../../src/agent/message.js";
import { detectRefusalErrorSignal } from "../../src/agent/refusal-detection.js";
import { AuthStore } from "../../src/auth/auth-store.js";
import { LLM_CALL_TYPE } from "../../src/cost/llm-call-type.js";
import { parseModelSpec } from "../../src/models/model-spec.js";
import { PiAiModelAdapter } from "../../src/models/pi-ai-model-adapter.js";
import { modelCatalog } from "../../src/models/pi-ai-models.js";
import { fetchOpenRouterEndpoints } from "../../src/models/provider-overrides.js";
import { seededOrder } from "../backtest.js";
import { ballot, parseScores, prompt, type Example } from "./lib.js";
import { buildArms, judges, rubric, type Seat } from "./plan.js";

const string = { type: "string" } as const;
const { values } = parseArgs({ options: {
  dir: string, home: string, stage: string, plan: string, limit: string, repeats: string, concurrency: string, budget: string,
} });
const { dir, home, stage } = values;
if (!dir || !home || !stage || !["prompt", "generate", "judge"].includes(stage)) {
  throw new Error("Required: --dir PATH --home MUADDIB_HOME --stage prompt|generate|judge [--limit N --repeats N --concurrency N --budget USD]");
}
const arms = buildArms(values.plan ?? "light");
const dataset = readFileSync(join(dir, "cases.json"), "utf8");
const { examples, seed }: { examples: Example[]; seed: string } = JSON.parse(dataset);
const limit = Number(values.limit ?? examples.length);
const repeats = Number(values.repeats ?? 2);
const concurrency = Number(values.concurrency ?? 4);
const budget = Number(values.budget ?? 20);
if (![limit, repeats, concurrency].every(n => Number.isSafeInteger(n) && n > 0) || limit > examples.length || !Number.isFinite(budget) || budget <= 0) throw new Error("Invalid limit, repeats, concurrency or budget");

// Freeze the experiment before spending anything. Limit, stage and concurrency may change on resume.
const hash = createHash("sha256").update(dataset);
for (const file of ["lib.ts", "plan.ts", "run.ts", "../backtest.ts", "../../src/agent/message.ts", "../../package-lock.json"]) hash.update(readFileSync(new URL(file, import.meta.url)));
const manifest = JSON.stringify({ hash: hash.digest("hex"), arms, judges, rubric, repeats }, null, 2);
const path = join(dir, "manifest.json");
const cache = join(dir, "calls");
if (!existsSync(path) && !existsSync(cache)) writeFileSync(path, manifest, { flag: "wx", mode: 0o600 });
if (readFileSync(path, "utf8") !== manifest) throw new Error("Dataset, code, dependencies or plan changed; use a new directory");
mkdirSync(cache, { recursive: true, mode: 0o700 });
let spent = readdirSync(cache).filter(f => f.endsWith(".json")).reduce((sum, f) => sum + JSON.parse(readFileSync(join(cache, f), "utf8")).cost, 0);
const adapter = new PiAiModelAdapter({ authStorage: AuthStore.create(join(home, "auth.json")) });
await modelCatalog.load(join(home, "models-store.json"));
const seats = stage === "judge" ? judges : stage === "prompt" ? arms.slice(0, 2) : arms;
for (const seat of seats) {
  const spec = parseModelSpec(seat.model);
  if (spec.provider === "openrouter") await fetchOpenRouterEndpoints(spec.modelId);
  const { model } = await adapter.resolve(seat.model);
  if (!model.reasoning || model.thinkingLevelMap?.[seat.reasoning] === null || !model.cost.output) throw new Error(`Missing pricing or reasoning support: ${seat.model}`);
}

const jobs: { id: string; seat: Seat; context: Context; blind?: ReturnType<typeof ballot> }[] = [];
for (const [i, ex] of examples.slice(0, limit).entries()) {
  for (let r = 0; r < repeats; r++) {
    const prefix = `${i}-${r}`;
    if (stage === "judge") {
      const replies = arms.map((_, a) => JSON.parse(readFileSync(join(cache, `${prefix}-a${a}.json`), "utf8")).text);
      for (const [j, seat] of judges.entries()) {
        const id = `${prefix}-j${j}`;
        const blind = ballot(replies, `${seed}:${id}:`);
        const content = JSON.stringify({ conversation: ex.messages.map(m => m.text), replies: blind.options });
        jobs.push({ id, seat, blind, context: { systemPrompt: rubric, messages: [{ role: "user", content, timestamp: 0 }] } });
      }
    } else {
      for (const [a, seat] of arms.slice(0, seats.length).entries()) {
        jobs.push({ id: `${prefix}-a${a}`, seat, context: prompt(ex, seat.model, seat.variant) });
      }
    }
  }
}

const queue = seededOrder(jobs.filter(j => !existsSync(join(cache, `${j.id}.json`))), seed);
console.log(`${stage}: ${queue.length} pending of ${jobs.length}; previously recorded $${spent.toFixed(3)}`);
async function worker() {
  while (queue.length) {
    if (spent >= budget) return; // let in-flight calls finish and checkpoint
    const { id, seat, context, blind } = queue.pop()!;
    const start = Date.now();
    const res = await adapter.completeSimple(seat.model, context, {
      callType: LLM_CALL_TYPE.AGENT_RUN,
      streamOptions: { reasoning: seat.reasoning, maxTokens: 4096, signal: AbortSignal.timeout(90_000) },
    });
    const ms = Date.now() - start;
    const cost = res.usage.cost.total;
    spent += cost;
    const raw = extractThinking(responseText(res)).text;
    const refusal = res.errorMessage && detectRefusalErrorSignal(res.errorMessage);
    const text = refusal ? "" : blind ? raw : stripResponsePrefixes(raw);
    const row = { id, ms, cost, text, raw, usage: res.usage, stop: res.stopReason, model: res.model, effort: res.thinkingLevel, error: res.errorMessage };
    const file = join(cache, `${id}.json`);
    try {
      // Never reroll safety blocks, empty responses or truncated jokes until they look good.
      if (!refusal && res.stopReason !== "stop" && res.stopReason !== "length") throw new Error(res.errorMessage || res.stopReason);
      if (refusal) console.warn(`${id}: ${refusal} (${blind ? "judge abstention" : "no reply"})`);
      const result = blind && !refusal ? { ...row, indices: blind.indices, scores: parseScores(text, blind) } : row;
      writeFileSync(file + ".tmp", JSON.stringify(result) + "\n", { mode: 0o600 });
      renameSync(file + ".tmp", file);
      console.log(`${id} ${seat.model} ${ms}ms $${spent.toFixed(3)} ${queue.length} queued`);
    } catch (error) {
      writeFileSync(join(cache, `${id}-failed-${start}.json`), JSON.stringify({ ...row, error: String(error) }), { mode: 0o600 });
      console.error(`Failed ${id} ${seat.model}: ${error}`);
      process.exitCode = 1;
    }
  }
}
await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
if (queue.length) throw new Error(`Reached $${budget} soft stop; resume with a higher --budget`);
