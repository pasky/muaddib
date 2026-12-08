import { describe, expect, it, vi } from "vitest";

import type { Usage } from "@earendil-works/pi-ai";

import { SessionLimits, createNudgeDecider } from "../src/agent/session-limits.js";
import { CostSpan } from "../src/cost/cost-span.js";
import { LLM_CALL_TYPE } from "../src/cost/llm-call-type.js";

describe("SessionLimits", () => {
  const usage = (input: number, costTotal: number): Usage => ({
    input,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + 10,
    cost: { input: costTotal, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
  });
  const spans = new WeakMap<SessionLimits, CostSpan>();
  const newLimits = (maxContextLength: number, maxCostUsd: number): SessionLimits => {
    const span = new CostSpan("execute");
    const limits = new SessionLimits(maxContextLength, maxCostUsd, span);
    spans.set(limits, span);
    return limits;
  };
  /** One assistant turn, billed as the session factory does it, then the turn boundary. */
  const turn = (limits: SessionLimits, u: Usage | undefined, stopReason: "toolUse" | "stop"): boolean => {
    if (u) {
      limits.recordUsage(u);
      spans.get(limits)!.recordUsage(LLM_CALL_TYPE.AGENT_RUN, "openai:gpt-4o-mini", u);
    }
    return limits.recordTurnEnd(stopReason);
  };

  it("tracks peak (not cumulative) context and cumulative cost", () => {
    const limits = newLimits(100_000, 1.0);
    turn(limits, usage(60_000, 0.1), "toolUse");
    turn(limits, usage(40_000, 0.1), "toolUse");
    expect(limits.reached).toBe(false);
    expect(limits.nearLimit).toBe(false);

    // Peak 60k + costs 0.2 — cheap turns push cumulative cost past 1.0 → reached via cost
    for (let i = 0; i < 9; i += 1) turn(limits, usage(1_000, 0.1), "toolUse");
    expect(limits.reached).toBe(true);
  });

  it("reaches via peak context and reports nearLimit at 80%", () => {
    const limits = newLimits(100_000, 1.0);
    turn(limits, usage(85_000, 0.01), "stop");
    expect(limits.nearLimit).toBe(true);
    expect(limits.reached).toBe(false);
    turn(limits, usage(100_000, 0.01), "stop");
    expect(limits.reached).toBe(true);
  });

  it("ignores turns without usage", () => {
    const limits = newLimits(100, 0.01);
    turn(limits, undefined, "toolUse");
    expect(limits.reached).toBe(false);
  });

  it("safety vent: aborts only after 10 post-limit toolUse turns", () => {
    const limits = newLimits(100_000, 1.0);
    // Not at limit: toolUse turns never arm the vent.
    for (let i = 0; i < 20; i += 1) {
      expect(turn(limits, usage(1_000, 0.001), "toolUse")).toBe(false);
    }
    // The limit-crossing toolUse turn itself counts as post-limit turn #1.
    expect(turn(limits, usage(100_000, 0.001), "toolUse")).toBe(false);
    for (let i = 0; i < 8; i += 1) {
      expect(turn(limits, usage(1_000, 0.001), "toolUse")).toBe(false);
    }
    // Post-limit toolUse turn #10 trips the vent.
    expect(turn(limits, usage(1_000, 0.001), "toolUse")).toBe(true);
    // Non-toolUse turns past the vent threshold still request abort.
    expect(turn(limits, usage(1_000, 0.001), "stop")).toBe(true);
  });

  it("bump re-arms the safety vent with a fresh 10-turn window", () => {
    const limits = newLimits(100_000, 1.0);
    // Reach the limit and burn 9 of the 10 vent turns.
    turn(limits, usage(100_000, 0), "toolUse");
    for (let i = 0; i < 8; i += 1) turn(limits, usage(1_000, 0), "toolUse");

    limits.bump(); // +10k tokens → unblocked, vent reset
    expect(limits.reached).toBe(false);

    // Reaching the ENLARGED ceiling grants a fresh window: turn #1, not #10.
    expect(turn(limits, usage(120_000, 0), "toolUse")).toBe(false);
    for (let i = 0; i < 8; i += 1) {
      expect(turn(limits, usage(1_000, 0), "toolUse")).toBe(false);
    }
    expect(turn(limits, usage(1_000, 0), "toolUse")).toBe(true);
  });

  it("counts subagent spend in its cost span, and bump grants headroom above an overshoot", () => {
    const limits = newLimits(100_000, 1.0);
    // E.g. an oracle call billed into a child span, finishing far past the cap.
    const oracle = spans.get(limits)!.createChild(LLM_CALL_TYPE.ORACLE);
    oracle.recordUsage(LLM_CALL_TYPE.ORACLE, "openai:gpt-4o", usage(1_000, 1.5));
    expect(limits.reached).toBe(true);

    limits.bump(); // +$0.10 on top of the $1.50 spent, not the $1.00 ceiling
    expect(limits.reached).toBe(false);
    turn(limits, usage(1_000, 0.09), "stop");
    expect(limits.reached).toBe(false);
    turn(limits, usage(1_000, 0.02), "stop");
    expect(limits.reached).toBe(true);
  });

  it("progress nudge splits initial ack (turn 0/1) from strict follow-up updates", () => {
    const now = 10_000_000;
    vi.useFakeTimers({ now });
    try {
      const limits = newLimits(100_000, 1.0);
      const tracker = { lastResponseAt: 0, responseCount: 0 };
      const highDecider = createNudgeDecider(limits, now, "high", tracker, undefined, 30);

      // Turn 0, high reasoning, nothing sent yet → initial heads-up nudge
      const turn0 = highDecider(0);
      expect(turn0).toBeTruthy();
      expect(turn0).toContain("<status>");
      expect(turn0).toContain("</status>");
      expect(turn0).toContain("same turn");
      expect(turn0).not.toContain("Do not narrate routine steps");

      // Turn 0, low/off reasoning, threshold not elapsed → no nudge
      const offDecider = createNudgeDecider(limits, now, "off", tracker, undefined, 30);
      expect(offDecider(0)).toBeNull();

      // Turn 1, high reasoning, still nothing sent → same initial nudge as fallback
      expect(highDecider(1)).toBe(turn0);

      // Once a status has been delivered, turn 1 high-reasoning shortcut does NOT re-fire
      tracker.lastResponseAt = now;
      tracker.responseCount = 1;
      expect(highDecider(1)).toBeNull();

      // After backoff elapses (60s for responseCount=1), follow-up uses strict anti-chatter wording
      vi.setSystemTime(now + 60_000);
      const followUp = highDecider(2);
      expect(followUp).toBeTruthy();
      expect(followUp).toContain("<status>");
      expect(followUp).toContain("</status>");
      expect(followUp).toContain("Do not narrate routine steps");
    } finally {
      vi.useRealTimers();
    }
  });

  it("progress nudge threshold doubles per delivered response, capped at 8×", () => {
    const now = 10_000_000;
    vi.useFakeTimers({ now });
    try {
      const nudgedAfter = (elapsedSeconds: number, responseCount: number): boolean => createNudgeDecider(
        newLimits(100_000, 1.0),
        0,
        "off",
        { lastResponseAt: now - elapsedSeconds * 1000, responseCount },
        undefined,
        30,
      )(2) !== null;
      for (const [responseCount, threshold] of [[0, 30], [1, 60], [2, 120], [3, 240], [7, 240]]) {
        expect(nudgedAfter(threshold - 0.001, responseCount)).toBe(false);
        expect(nudgedAfter(threshold, responseCount)).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
