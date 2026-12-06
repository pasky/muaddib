/**
 * E2E test: Refusal → fallback → annotated response (Scenario #3)
 *
 * Exercises the full pipeline from IrcRoomMonitor.processMessageEvent through
 * the real RoomMessageHandler, CommandExecutor, SessionRunner, and Agent loop.
 *
 * Mock boundaries:
 *   - `streamSimple` on the shared `piAiModels` instance (scripted LLM responses)
 *   - `authStorage` on runtime (returns fake keys)
 *
 * Verification:
 *   - FakeSender.sent contains the response with `[refusal fallback to ...]`
 *   - ChatHistoryStore has the persisted messages
 */

import { rm } from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildArc } from "../../src/rooms/message.js";
import {
  type E2EContext,
  type StreamMockState,
  buildIrcMonitor,
  buildRuntime,
  createE2EContext,
  createStreamMockState,
  deepMerge,
  e2eConfig,
  errorStream,
  handleStreamSimpleCall,
  resetStreamMock,
  textStream,
} from "./helpers.js";

// ── Mock streamSimple ──

const mockState: StreamMockState = createStreamMockState();

vi.mock("../../src/models/pi-ai-models.js", async () => {
  const { buildPiAiModelsMock } = await import("../pi-ai-models-mock.js");
  return buildPiAiModelsMock({
    streamSimple: (...args: unknown[]) => handleStreamSimpleCall(mockState, ...args),
    completeSimple: async () => {
      throw new Error("completeSimple should not be called in this test");
    },
  });
});

// ── Test suite ──

describe("E2E: Refusal → fallback → annotated response", () => {
  let ctx: E2EContext;

  beforeEach(async () => {
    ctx = await createE2EContext();
    resetStreamMock(mockState);
  });

  afterEach(async () => {
    await ctx.history.close();
    await rm(ctx.tmpHome, { recursive: true, force: true });
  });

  it("detects refusal, switches to fallback model, and annotates response", async () => {
    // Script LLM responses:
    // 1. Primary model returns refusal text
    // 2. Fallback model returns actual answer
    mockState.responses = [
      textStream('{"is_refusal": true, "reason": "content policy"}'),
      textStream("The answer to your question is 42."),
    ];

    // No trigger-level stage, so the pinned global agent.refusalFallbackModels runs.
    const runtime = buildRuntime(ctx, deepMerge(e2eConfig(), {
      rooms: {
        common: {
          command: {
            modes: { serious: { triggers: { "!s": { refusalFallbackModels: [] } } } },
          },
        },
      },
    }));

    const monitor = buildIrcMonitor(runtime, ctx.sender);

    await monitor.processMessageEvent({
      type: "message",
      subtype: "public",
      server: "libera",
      target: "#test",
      nick: "alice",
      message: "muaddib: !s What is the meaning of life?",
    });

    // Verify streamSimple was called twice (primary + fallback)
    expect(mockState.calls).toHaveLength(2);

    // onResponse sends ALL assistant texts — the refusal text first, then the
    // fallback answer (with suffix).  Both are delivered to the room.
    expect(ctx.sender.sent.length).toBeGreaterThanOrEqual(2);

    // First message: the refusal text from the primary model (no suffix)
    const refusalResponse = ctx.sender.sent[0];
    expect(refusalResponse.target).toBe("#test");
    expect(refusalResponse.server).toBe("libera");
    expect(refusalResponse.message).toContain("is_refusal");

    // Second message: the real answer from the fallback model (with suffix)
    const mainResponse = ctx.sender.sent[1];
    expect(mainResponse.target).toBe("#test");
    expect(mainResponse.server).toBe("libera");
    expect(mainResponse.message).toContain("The answer to your question is 42.");
    expect(mainResponse.message).toContain("[refusal fallback to");
    expect(mainResponse.message).toContain("claude-sonnet-5");

    // Verify history has the persisted messages (both refusal + fallback answer)
    const historyRows = await ctx.history.getFullHistory(buildArc("libera", "#test"));
    const botMessages = historyRows.filter((row) => row.nick === "muaddib");
    expect(botMessages.length).toBeGreaterThanOrEqual(2);
    const fallbackMessage = botMessages.find((row) => row.message.includes("The answer to your question is 42."));
    expect(fallbackMessage).toBeDefined();
    expect(fallbackMessage!.message).toContain("[refusal fallback to");
  }, 30_000);

  it("retries a rate-limited model on its overload fallback instead of the same model", async () => {
    mockState.responses = [
      errorStream('429: {"message":"Provider returned error","code":429,"metadata":{"raw":"xiaomi/mimo is temporarily rate-limited upstream."}}'),
      textStream("Grok says hi."),
    ];

    const runtime = buildRuntime(ctx, deepMerge(e2eConfig(), {
      rooms: {
        common: {
          command: {
            modes: { serious: { triggers: { "!s": { overloadFallbackModels: ["anthropic:claude-sonnet-5"] } } } },
          },
        },
      },
    }));
    const monitor = buildIrcMonitor(runtime, ctx.sender);

    await monitor.processMessageEvent({
      type: "message",
      subtype: "public",
      server: "libera",
      target: "#test",
      nick: "alice",
      message: "muaddib: !s hello",
    });

    // pi's auto-retry went straight to the fallback model.
    expect(mockState.calls.map((call) => (call.model as { provider: string; id: string }).provider))
      .toEqual(["openai", "anthropic"]);
    expect(ctx.sender.sent.map((sent) => sent.message)).toEqual([
      expect.stringMatching(/Grok says hi\. \[overload fallback to claude-sonnet-5\]/),
    ]);
  }, 30_000);

  // [internal monologue] retry behaviour is covered by the unit-level
  // "retries when final response is [internal monologue]" test in
  // session-runner.test.ts.  E2E validation was removed because the retry
  // delays (5 s / 20 s / 60 s) make a real-timer e2e test impractical.
});
