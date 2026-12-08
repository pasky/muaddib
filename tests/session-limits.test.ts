import { describe, expect, it, vi } from "vitest";

import type { Usage } from "@earendil-works/pi-ai";

import { SessionLimits, createNudgeDecider } from "../src/agent/session-limits.js";

describe("SessionLimits", () => {
  const usage = (input: number, costTotal: number): Usage => ({
    input,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + 10,
    cost: { input: costTotal, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
  });
  /** One assistant turn: its LLM call's usage, then the turn boundary. */
  const turn = (limits: SessionLimits, u: Usage | undefined, stopReason: "toolUse" | "stop"): boolean => {
    if (u) limits.recordUsage(u);
    return limits.recordTurnEnd(stopReason);
  };

  it("hands over billed usage since the previous take, without touching the ceilings", () => {
    const limits = new SessionLimits(100_000, 1.0);
    turn(limits, usage(1_000, 0.02), "toolUse");
    // A compaction summarization is an LLM call without a turn boundary.
    limits.recordUsage(usage(4_000, 0.03));

    const mainRun = limits.takeUsage();
    expect(mainRun.usage.cost.total).toBeCloseTo(0.05, 5);
    expect(mainRun.usage.input).toBe(5_000);
    expect(mainRun.usage.totalTokens).toBe(5_020);
    expect(mainRun.peakTurnInput).toBe(4_000);

    // A follow-up prompt on the same session gets exactly its own share ...
    turn(limits, usage(2_000, 0.5), "stop");
    const followUp = limits.takeUsage();
    expect(followUp.usage.cost.total).toBeCloseTo(0.5, 5);
    expect(followUp.usage.input).toBe(2_000);
    expect(followUp.peakTurnInput).toBe(2_000);
    // ... while the take already handed out is untouched.
    expect(mainRun.usage.cost.total).toBeCloseTo(0.05, 5);

    // Nothing new since the last take.
    expect(limits.takeUsage().usage.cost.total).toBe(0);

    // The ceilings still see the cumulative picture: $0.55 of $1 is near the limit.
    expect(limits.nearLimit).toBe(false);
    turn(limits, usage(1_000, 0.3), "stop");
    expect(limits.nearLimit).toBe(true);
    expect(limits.reached).toBe(false);
  });

  it("tracks peak (not cumulative) context and cumulative cost", () => {
    const limits = new SessionLimits(100_000, 1.0);
    turn(limits, usage(60_000, 0.1), "toolUse");
    turn(limits, usage(40_000, 0.1), "toolUse");
    expect(limits.reached).toBe(false);
    expect(limits.nearLimit).toBe(false);

    // Peak 60k + costs 0.2 — cheap turns push cumulative cost past 1.0 → reached via cost
    for (let i = 0; i < 9; i += 1) turn(limits, usage(1_000, 0.1), "toolUse");
    expect(limits.reached).toBe(true);
  });

  it("reaches via peak context and reports nearLimit at 80%", () => {
    const limits = new SessionLimits(100_000, 1.0);
    turn(limits, usage(85_000, 0.01), "stop");
    expect(limits.nearLimit).toBe(true);
    expect(limits.reached).toBe(false);
    turn(limits, usage(100_000, 0.01), "stop");
    expect(limits.reached).toBe(true);
  });

  it("ignores turns without usage", () => {
    const limits = new SessionLimits(100, 0.01);
    turn(limits, undefined, "toolUse");
    expect(limits.reached).toBe(false);
  });

  it("safety vent: aborts only after 10 post-limit toolUse turns", () => {
    const limits = new SessionLimits(100_000, 1.0);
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
    const limits = new SessionLimits(100_000, 1.0);
    // Reach the limit and burn 9 of the 10 vent turns.
    turn(limits, usage(100_000, 0), "toolUse");
    for (let i = 0; i < 8; i += 1) turn(limits, usage(1_000, 0), "toolUse");

    limits.bump(0, 0); // floored to +10k tokens → unblocked, vent reset
    expect(limits.reached).toBe(false);

    // Reaching the ENLARGED ceiling grants a fresh window: turn #1, not #10.
    expect(turn(limits, usage(120_000, 0), "toolUse")).toBe(false);
    for (let i = 0; i < 8; i += 1) {
      expect(turn(limits, usage(1_000, 0), "toolUse")).toBe(false);
    }
    expect(turn(limits, usage(1_000, 0), "toolUse")).toBe(true);
  });

  it("bump grants headroom above spend that overshot the ceiling", () => {
    const limits = new SessionLimits(100_000, 1.0);
    limits.recordToolSpend(1.5); // e.g. an oracle call finishing far past the cap
    expect(limits.reached).toBe(true);

    limits.bump(0, 0); // +$0.10 floor on top of the $1.50 spent, not the $1.00 ceiling
    expect(limits.reached).toBe(false);
    limits.recordToolSpend(0.09);
    expect(limits.reached).toBe(false);
    limits.recordToolSpend(0.02);
    expect(limits.reached).toBe(true);
  });

  it("progress nudge splits initial ack (turn 0/1) from strict follow-up updates", () => {
    const now = 10_000_000;
    vi.useFakeTimers({ now });
    try {
      const limits = new SessionLimits(100_000, 1.0);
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
        new SessionLimits(100_000, 1.0),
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

  it("bump floors increments at 10% of the original limits", () => {
    const limits = new SessionLimits(100_000, 1.0);
    turn(limits, usage(105_000, 0.001), "stop");
    expect(limits.reached).toBe(true);

    limits.bump(100, 0.001); // tiny → floored to 10_000 tokens / $0.1
    expect(limits.reached).toBe(false); // 105k < 110k

    limits.bump(50_000, 0.5); // above floor → taken verbatim
    turn(limits, usage(159_000, 0), "stop");
    expect(limits.reached).toBe(false); // 159k < 160k
    // Floors stay anchored to the ORIGINAL limits, not the bumped ones.
    limits.bump(1, 0);
    turn(limits, usage(169_000, 0), "stop");
    expect(limits.reached).toBe(false); // 169k < 170k
  });
});
