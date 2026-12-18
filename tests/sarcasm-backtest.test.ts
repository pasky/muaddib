import { describe, expect, it } from "vitest";

import { ballot, compare, extract, parseScores, prompt, sample } from "../scripts/sarcasm-backtest/lib.js";
import { buildArms } from "../scripts/sarcasm-backtest/plan.js";
import { humanGrades, pairedDelta, summarize, vote } from "../scripts/sarcasm-backtest/stats.js";

const persona = "You are IRC user Bot (!d/!D sarcastic=gpt-6.3-astra, !u unsafe=x; currently using !S=gpt-6.3-astra. Your software is based on git.) and you are known for your sharp sarcasm. You are also extremely clever and never make things up. Play along, and say a single very brief but surprisingly witty comeback message that makes everyone chuckle. BRIEF means single sentence (brevity is the soult of wit).";
const reminder = "REMEMBER: It's time to be extremely clever and bring out in FULL FORCE your sharp sarcasm and cynical, dry, rough sense of humor. Go be surprisingly witty.";
const question = "------------------------------\n[11:00] <alice> Bot: !S jak je?";
const input = [
  { role: "developer", content: persona + "\n\nFilesystem: secret" },
  { role: "assistant", content: [{ type: "output_text", text: "[10:58] <Bot> včera" }] },
  { role: "assistant", content: [{ type: "output_text", text: "[10:58] <Bot> [internal monologue] secret" }] },
  { role: "user", content: [{ type: "input_text", text: question }] },
  { role: "user", content: [{ type: "input_text", text: `<meta>${reminder} *If* you use tools...</meta>` }] },
  { type: "configuration_update" },
];
const log = (payload: unknown) => `llm_io payload agent_stream ${JSON.stringify(payload, null, 2)}\nDelivering response arc=foo response=LEAK`;
const id = "2026-12-10/server##irc/12-00-00-example.log";

describe("!d replay", () => {
  it("keeps just the IRC transcript, preserves dotted names and changes only the intended prompt fragments", () => {
    const ex = extract(log({ input }), id)!;
    expect(ex.messages.map(m => m.text)).toEqual(["[10:58] <Bot> včera", question]);
    const original = prompt(ex, "openai:gpt-6.3-astra", "current");
    expect(original.systemPrompt).toBe(persona);
    expect(original.messages.at(-1)?.content).toBe(`<meta>${reminder}</meta>`);
    const softer = prompt(ex, "openai:gpt-6.3-astra", "reminder");
    expect(softer.systemPrompt).toBe(original.systemPrompt);
    expect(softer.messages.slice(0, -1)).toEqual(original.messages.slice(0, -1));
    expect(softer.messages.at(-1)?.content).not.toMatch(/FULL FORCE|extremely clever/);
    const alt = prompt(ex, "openrouter:google/gemini-4-neon#vertex", "light");
    expect(alt.systemPrompt).toContain("using !S=gemini-4-neon. Your software");
    expect(alt.systemPrompt).toContain("never make things up");
    expect(JSON.stringify(alt)).not.toMatch(/secret|LEAK|clever|FULL FORCE|surprisingly witty|astra/);
    expect(alt.messages.slice(0, -1)).toEqual(original.messages.slice(0, -1));
    expect(() => prompt({ ...ex, persona: "drift" }, "openai:x", "light")).toThrow();
  });

  it("accepts chat completions too, skips other modes, overrides and incomplete first calls", () => {
    const messages = [{ role: "system", content: persona }, { role: "user", content: question }, { role: "user", content: `<meta>${reminder}</meta>` }];
    const text = log({ messages });
    expect(extract(text, id)?.messages).toHaveLength(1);
    expect(extract(text.replace("using !S", "using !a"), id)).toBeUndefined();
    expect(extract(text.replace("jak je?", "@openai:other jak je?"), id)).toBeUndefined();
    expect(extract(text.replace("jak je?", "nakresli nám psa"), id)).toBeUndefined();
    expect(extract(text.replace("jak je?", "a@example.com 123456789"), id)?.messages[0].text).toContain("[email] [number]");
    expect(extract(`llm_io payload agent_stream {\nBROKEN\n}\n${text}`, id)).toBeUndefined();
  });

  it("samples independently of traversal order, caps arcs, and separates nearby conversations", () => {
    const ex = extract(log({ input }), id)!;
    const pool = [ex, { ...ex, id: id.replace("12-00", "12-05") }, { ...ex, id: id.replace("12-00", "15-00") }];
    expect(sample(pool, "seed", 3, 3)).toHaveLength(2);
    expect(sample(pool, "seed", 3, 1)).toHaveLength(1);
    expect(sample(pool, "seed", 3, 3)).toEqual(sample(pool.reverse(), "seed", 3, 3));
  });

  it("blinds, collapses duplicate replies and maps votes back; rejects missing or invalid scores", () => {
    const b = ballot(["first", "second", "first"], "blind");
    expect([...b.options].sort()).toEqual(["first", "second"]);
    const again = ballot(["first", "second", "first"], "blind");
    expect(parseScores(JSON.stringify(again.options.map(t => t === "first" ? 0 : 3)), again)).toEqual([0, 3, 0]);
    for (const bad of ["[0]", "[0,4]", "[0,1.5]", '[0,"1"]', "[0,1,2]"]) {
      expect(() => parseScores(bad, again)).toThrow();
    }
  });

  it("treats a blocked generator as a miss, a blocked judge as an abstention and never swallows missing votes", () => {
    const blocked = { text: "", error: "See refusals-and-fallback" };
    const replies = ["a", "", "b"];
    expect(vote({ scores: [1, 3, 0] }, replies)).toEqual([1, 0, 0]);
    expect(vote(blocked, replies)).toBeUndefined();
    expect(() => vote({ error: "network" }, replies)).toThrow();
    expect(() => vote({ scores: [1] }, replies)).toThrow();
  });

  it("keeps self votes in the main estimate and uses the same judge subset for both sides of each sensitivity check", () => {
    const arm = { model: "a", lab: "X" };
    const control = { model: "b", lab: "Y" };
    const judges = [arm, control, { model: "c", lab: "X" }, { model: "d", lab: "Z" }];
    const cases = [[[[3, 0], [3, 0], [2, 0], [0, 3]]]];
    const result = summarize(cases, judges, [arm, control], 0, 1);
    expect(result.mean).toBe(2);
    expect(result.noSelf).toBeCloseTo(5 / 3);
    expect(result.noLab).toBe(1.5);
    expect(result.all.wins).toBe(1);
    expect(result.neutral?.losses).toBe(1);
    expect(result.perJudge).toEqual([3, 3, 2, 0]);
  });

  it("compares models under matching prompts and holds reasoning fixed across prompt treatments", () => {
    for (const plan of ["light", "reminder"]) {
      const [base, treatment, ...others] = buildArms(plan);
      expect(treatment).toEqual({ ...base, variant: plan });
      expect(others.every(other => other.variant === (plan === "light" ? treatment : base).variant)).toBe(true);
    }
    expect(() => buildArms("typo")).toThrow();
  });

  it("accepts partial human grading sheets but rejects ratings from another plan or edited options", () => {
    const blank = "A\nGrades 0-0: \nB\nGrades 1-0: \n";
    const sheet = "A\nGrades 0-0: [2,0]\nB\nGrades 1-0:\n";
    expect([...humanGrades(blank, sheet)]).toEqual([["0-0", "[2,0]"]]);
    expect(() => humanGrades(blank, sheet.replace("A", "C"))).toThrow();
  });

  it("estimates uncertainty across cases rather than inflating n with duplicate ballots", () => {
    const votes = [[[1, 3]], [[2, 1]], [[2, 1]]];
    const result = pairedDelta(votes, 1, 0);
    expect(result.delta).toBe(0);
    expect(result.se).toBeCloseTo(1);
    expect(pairedDelta(votes.map(v => [...v, ...v]), 1, 0)).toEqual(result);
  });

  it("counts paired wins at case level, not one observation per judge or repeat", () => {
    expect(compare([[[0, 3], [0, 3], [1, 0]], [[0, 1], [1, 0]], [[3, 2]]], 1, 0)).toEqual({ wins: 1, ties: 1, losses: 1 });
  });
});
