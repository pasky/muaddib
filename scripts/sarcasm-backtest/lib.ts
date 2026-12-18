import type { Context } from "@earendil-works/pi-ai";

import { modelStrCore } from "../../src/models/model-spec.js";
import { parseLlmIoBlocks, seededOrder, toMessages, type DatasetMessage } from "../backtest.js";
import { rubric, type Arm } from "./plan.js";

export interface Example {
  id: string;
  persona: string;
  reminder: string;
  messages: DatasetMessage[];
}

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || !content.every(p => ["text", "input_text", "output_text"].includes(p?.type) && typeof p.text === "string")) return "";
  return content.map(p => p.text).join("\n");
}

/** Never select on the reply or fall through to a later tool turn. */
export function extract(log: string, id: string): Example | undefined {
  const start = log.indexOf("llm_io payload agent_stream ");
  if (start < 0) return;
  const next = log.indexOf("\n}", start);
  if (next < 0) return;
  const [block] = parseLlmIoBlocks(log.slice(start, next + 2));
  if (!block || block.line !== 0) return;
  const p = block.json;
  const items = p.input ?? p.messages;
  if (!Array.isArray(items)) return;
  const system = text(p.system) || text(items.find(m => ["system", "developer"].includes(m.role) && m.content)?.content);
  const persona = system.split("\nFilesystem:")[0].trim();
  if (!persona.startsWith("You are IRC user ") || !/currently using !(d|S)=/.test(persona) || !persona.includes("sharp sarcasm")) return;
  const messages: DatasetMessage[] = [];
  for (const m of items) {
    if (m.role !== "assistant" && m.role !== "user") continue;
    const line = text(m.content).replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, "[email]").replace(/\b\d{9,}\b/g, "[number]");
    if (!line) return; // no multimodal inputs
    if (!line.includes("[internal monologue]") && !line.startsWith("<context_summary>")) messages.push({ role: m.role, text: line });
  }
  const reminder = messages.pop()?.text.match(/^<meta>(REMEMBER: .*?)(?: \*If\*|<\/meta>)/)?.[1];
  const last = messages.at(-1);
  if (!reminder || last?.role !== "user" || !last.text.startsWith("----------") || /@\S+:\S+/.test(last.text)) return;
  // No tools: omit explicit image requests and bare URLs, not ordinary conversation about them.
  if (/:\s*(?:![dS]\s+)?(?:https?:\/\/\S+\s*$|(?:nakresli|namaluj|draw|paint)\s)/i.test(last.text)) return;
  return { id, persona, reminder, messages };
}

/** One per arc per half hour, including across day boundaries. */
export function sample(pool: Example[], seed: string, size: number, cap: number): Example[] {
  const times = new Map<string, number[]>();
  const out: Example[] = [];
  for (const ex of seededOrder(pool, seed)) {
    const [day, arc, name] = ex.id.split("/");
    const t = Date.parse(`${day}T${name.slice(0, 8).replaceAll("-", ":")}Z`);
    if (!Number.isFinite(t)) throw new Error(`Unexpected log path: ${ex.id}`);
    const seen = times.get(arc) ?? [];
    if (seen.length >= cap || seen.some(other => Math.abs(t - other) < 30 * 60_000)) continue;
    times.set(arc, [...seen, t]);
    out.push(ex);
    if (out.length === size) break;
  }
  return out;
}

export function prompt(ex: Example, model: string, variant: Arm["variant"]): Context {
  // Match whole labels (including dotted versions), never arbitrary occurrences in history.
  const label = modelStrCore(model);
  let systemPrompt = ex.persona.replace(/(!d\/!D sarcastic=)[^,]+,/, `$1${label},`)
    .replace(/(currently using !(?:d|S)=)\S+\. Your software/, `$1${label}. Your software`);
  if (!systemPrompt.includes(`!d/!D sarcastic=${label},`) || !systemPrompt.includes(`=${label}. Your software`)) throw new Error(`Unrecognized model slots: ${ex.id}`);
  let reminder = ex.reminder;
  if (variant === "light") {
    for (const [before, after] of [
      ["You are also extremely clever and never make things up.", "You never make things up."],
      ["a single very brief but surprisingly witty comeback message that makes everyone chuckle", "a single very brief comeback"],
    ]) {
      if (!systemPrompt.includes(before)) throw new Error(`Prompt drift: ${ex.id}`);
      systemPrompt = systemPrompt.replace(before, after);
    }
  }
  if (variant !== "current") {
    if (reminder !== "REMEMBER: It's time to be extremely clever and bring out in FULL FORCE your sharp sarcasm and cynical, dry, rough sense of humor. Go be surprisingly witty.") throw new Error(`Reminder drift: ${ex.id}`);
    reminder = variant === "light" ? "REMEMBER: Keep it short and dry." : "REMEMBER: Play along with your usual dry, sarcastic sense of humor.";
  }
  return { systemPrompt, messages: [...toMessages(ex), { role: "user", content: `<meta>${reminder}</meta>`, timestamp: 0 }] };
}

/** The judge sees only options; indices maps original arms back to their slots. */
export function ballot(replies: string[], seed: string) {
  const options = seededOrder([...new Set(replies)].map((reply, i) => ({ id: String(i), reply })), seed).map(o => o.reply);
  return { options, indices: replies.map(t => options.indexOf(t)) };
}

export function judgeContext(conversation: string[], { options }: ReturnType<typeof ballot>): Context {
  const content = JSON.stringify({ conversation, replies: options });
  return { systemPrompt: rubric, messages: [{ role: "user", content, timestamp: 0 }] };
}

export function parseScores(raw: string, b: ReturnType<typeof ballot>): number[] {
  const scores = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
  if (!Array.isArray(scores) || scores.length !== b.options.length || !scores.every(s => Number.isInteger(s) && s >= 0 && s <= 3)) {
    throw new Error("Expected one integer 0–3 per option");
  }
  return b.indices.map(i => scores[i]);
}

/** [case][judge × repetition][arm]. Each conversation votes just once. */
export function compare(cases: number[][][], candidate: number, baseline: number) {
  const result = { wins: 0, ties: 0, losses: 0 };
  for (const votes of cases) {
    const diff = votes.reduce((sum, scores) => sum + scores[candidate] - scores[baseline], 0);
    result[diff > 0 ? "wins" : diff < 0 ? "losses" : "ties"]++;
  }
  return result;
}
