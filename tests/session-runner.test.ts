import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Usage } from "@earendil-works/pi-ai";
import { AuthStore } from "../src/auth/auth-store.js";
import { sumAssistantUsage } from "../src/cost/usage.js";

import type { Mock } from "vitest";

let mockCreateAgentSessionForInvocation: Mock<(...args: unknown[]) => unknown>;

vi.mock("../src/agent/session-factory.js", () => ({
  createAgentSessionForInvocation: (...args: unknown[]) => mockCreateAgentSessionForInvocation(...args),
}));

import { SessionRunner } from "../src/agent/session-runner.js";

function makeUsage(multiplier = 1): Usage {
  return {
    input: 1 * multiplier,
    output: 2 * multiplier,
    cacheRead: 3 * multiplier,
    cacheWrite: 4 * multiplier,
    totalTokens: 5 * multiplier,
    cost: {
      input: 0.1 * multiplier,
      output: 0.2 * multiplier,
      cacheRead: 0.3 * multiplier,
      cacheWrite: 0.4 * multiplier,
      total: 1 * multiplier,
    },
  };
}

// ---------------------------------------------------------------------------
// Shared test helpers — session mock + runner factory
// ---------------------------------------------------------------------------

interface MockSessionCtx {
  session: any;
  bumpSessionLimits: Mock;
  callbacks: Array<(event: any) => void>;
  agent: {
    state: { model: any };
    hasQueuedMessages: ReturnType<typeof vi.fn>;
    continue: ReturnType<typeof vi.fn>;
  };
  ensureProviderKey: ReturnType<typeof vi.fn>;
  responseTracker: { lastResponseAt: number; responseCount: number };
  /** What the factory's getOverloadFallbackModel() reports. */
  overloadFallbackModel: string | null;
}

/** Create a mock session wired to mockCreateAgentSessionForInvocation. */
function makeMockSession(opts: {
  promptImpl?: (ctx: MockSessionCtx) => Promise<void>;
  messages?: any[];
  visionFallbackActivated?: boolean;
  dispose?: ReturnType<typeof vi.fn>;
} = {}): MockSessionCtx {
  const callbacks: Array<(event: any) => void> = [];
  const session: any = {
    messages: opts.messages ?? ([] as any[]),
    subscribe: vi.fn((cb: (event: any) => void) => { callbacks.push(cb); return vi.fn(); }),
    prompt: vi.fn(),
  };
  if (opts.dispose) session.dispose = opts.dispose;
  const agent = {
    state: { model: null as any },
    hasQueuedMessages: vi.fn(() => false),
    continue: vi.fn(async () => {}),
  };
  const ensureProviderKey = vi.fn(async () => {});
  const ctx: MockSessionCtx = {
    session, callbacks, agent, ensureProviderKey, bumpSessionLimits: vi.fn(), overloadFallbackModel: null,
    responseTracker: { lastResponseAt: 0, responseCount: 0 },
  };

  if (opts.promptImpl) {
    session.prompt.mockImplementation(() => opts.promptImpl!(ctx));
  }

  mockCreateAgentSessionForInvocation.mockReturnValue({
    session,
    agent,
    ensureProviderKey,
    responseTracker: ctx.responseTracker,
    switchModel: (resolved: any) => { agent.state.model = resolved.model; },
    getVisionFallbackActivated: () => opts.visionFallbackActivated ?? false,
    getOverloadFallbackModel: () => ctx.overloadFallbackModel,
    bumpSessionLimits: ctx.bumpSessionLimits,
    // The real factory tracks this from LLM calls; the mock derives it from
    // the scripted messages, which carry the same per-turn usage.
    getPeakContextLength: () => sumAssistantUsage(session.messages).peakTurnInput,
  });

  return ctx;
}

/** Emit standard events: tool call + assistant message + turn_end. */
function emitAssistantResponse(ctx: MockSessionCtx, text: string, opts?: {
  stopReason?: string;
  usageMultiplier?: number;
  withToolCall?: { name: string; isError?: boolean };
}): void {
  const { session, callbacks } = ctx;
  if (opts?.withToolCall) {
    callbacks.forEach((cb) => cb({ type: "tool_execution_start", toolName: opts.withToolCall!.name, args: {} }));
    callbacks.forEach((cb) => cb({
      type: "tool_execution_end", toolName: opts.withToolCall!.name,
      isError: opts.withToolCall!.isError ?? false,
      result: [{ type: "text", text: "ok" }],
    }));
  }
  session.messages.push({
    role: "assistant",
    content: opts?.withToolCall
      ? [{ type: "text", text }, { type: "toolCall", id: "tc1", name: opts.withToolCall.name, arguments: {} }]
      : [{ type: "text", text }],
    usage: makeUsage(opts?.usageMultiplier ?? 1),
    stopReason: opts?.stopReason ?? "stop",
  });
  callbacks.forEach((cb) => cb({ type: "message_end", message: session.messages.at(-1) }));
  callbacks.forEach((cb) => cb({ type: "turn_end" }));
}

function emitToolResult(ctx: MockSessionCtx, toolName: string, text: string, isError = false): void {
  const { session, callbacks } = ctx;
  callbacks.forEach((cb) => cb({ type: "tool_execution_start", toolName, args: {} }));
  session.messages.push({
    role: "toolResult", toolCallId: `tc${session.messages.length}`, toolName,
    content: [{ type: "text", text }], isError, timestamp: Date.now(),
  });
  callbacks.forEach((cb) => cb({
    type: "tool_execution_end", toolName, isError,
    result: [{ type: "text", text }],
  }));
}

const defaultModelAdapter = {
  resolve: (spec: string) => ({
    spec: { provider: spec.split(":")[0], modelId: spec.split(":")[1] },
    model: { provider: spec.split(":")[0], id: spec.split(":")[1] },
  }),
} as any;
const defaultLogger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

function makeRunner(overrides: Record<string, any> = {}): SessionRunner {
  return new SessionRunner({
    model: "openai:gpt-4o-mini",
    systemPrompt: "sys",
    authStorage: AuthStore.inMemory(),
    logger: defaultLogger(),
    modelAdapter: defaultModelAdapter,
    ...overrides,
  });
}

describe("SessionRunner", () => {
  beforeEach(() => {
    mockCreateAgentSessionForInvocation = vi.fn();
  });

  it("runs BYOK sessions on OpenRouter equivalents of Radius models, without retrying the primary", async () => {
    makeMockSession({ promptImpl: async (c) => emitAssistantResponse(c, "I'm sorry, but I can't help with that.") });
    const resolved: string[] = [];
    const runner = new SessionRunner({
      model: "radius:kimi-k3",
      systemPrompt: "system",
      authStorage: AuthStore.inMemory().withOpenRouterOverride("sk-user"),
      modelAdapter: { resolve: (spec: string) => { resolved.push(spec); return defaultModelAdapter.resolve(spec); } } as any,
    });
    await runner.prompt("hello", {
      visionFallbackModel: "radius:gemini-4-neon",
      refusalFallbackModels: ["openrouter:moonshotai/kimi-k3", "radius:kimi-k3"],
      overloadFallbackModels: ["radius:gemini-4-neon", "openrouter:google/gemini-4-neon"],
    });
    expect(mockCreateAgentSessionForInvocation).toHaveBeenCalledWith(expect.objectContaining({
      model: "openrouter:moonshotai/kimi-k3",
      visionFallbackModel: "openrouter:google/gemini-4-neon",
      overloadFallbackModels: ["openrouter:google/gemini-4-neon"],
    }));
    expect(new Set(resolved)).toEqual(new Set(["openrouter:moonshotai/kimi-k3"]));
  });

  it("retries empty completions and aggregates usage/tool+turn counters", async () => {
    vi.useFakeTimers();
    try {
      const deliveredTexts: string[] = [];
      const unsubscribe = vi.fn();
      const ctx = makeMockSession({
        promptImpl: async (c) => {
          c.callbacks.forEach((cb) => cb({ type: "turn_end" }));
          c.callbacks.forEach((cb) => cb({ type: "tool_execution_start", toolName: "bash", args: { x: 1 } }));
          c.callbacks.forEach((cb) => cb({
            type: "tool_execution_end", toolName: "bash", isError: false,
            result: [{ type: "text", text: "ok" }],
          }));

          const promptText = c.session.prompt.mock.lastCall?.[0] as string ?? "";
          if (promptText.includes("No valid text")) {
            c.session.messages.push({
              role: "assistant", content: [{ type: "text", text: "final answer" }],
              usage: makeUsage(2), stopReason: "stop",
            });
            c.callbacks.forEach((cb) => cb({ type: "message_end", message: c.session.messages.at(-1) }));
            return;
          }

          c.session.messages.push({
            role: "assistant", content: [{ type: "text", text: "   " }],
            usage: makeUsage(1), stopReason: "max_tokens",
          });
          c.callbacks.forEach((cb) => cb({ type: "message_end", message: c.session.messages.at(-1) }));
        },
      });
      // Override subscribe to track unsubscribe
      ctx.session.subscribe = vi.fn((cb: any) => { ctx.callbacks.push(cb); return unsubscribe; });

      const runner = makeRunner({ onResponse: (text: string) => { deliveredTexts.push(text); } });
      const promise = runner.prompt("hello");
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.text).toBe("final answer");
      expect(result.iterations).toBe(2);
      expect(result.toolCallsCount).toBe(2);
      expect(result.peakTurnInput).toBe(16);
      expect(result.stopReason).toBe("stop");
      expect(ctx.ensureProviderKey).toHaveBeenCalledWith("openai");
      expect(unsubscribe).not.toHaveBeenCalled();
      // Retry diagnostic is sent through onResponse (visible in normal mode)
      // and counts toward responseTracker so subsequent turns don't treat it
      // as total silence.
      expect(deliveredTexts).toContain("final answer");
      expect(deliveredTexts.some(t => t.startsWith("Error: empty assistant text"))).toBe(true);
      expect(ctx.responseTracker.responseCount).toBe(2);
      await result.session!.dispose();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries when final response is [internal monologue]", async () => {
    vi.useFakeTimers();
    try {
      const ctx = makeMockSession({
        promptImpl: async (c) => {
          const promptText = c.session.prompt.mock.lastCall?.[0] as string ?? "";
          if (promptText.includes("No valid text")) {
            c.session.messages.push({
              role: "assistant", content: [{ type: "text", text: "real answer" }],
              usage: makeUsage(), stopReason: "stop",
            });
            c.callbacks.forEach((cb) => cb({ type: "message_end", message: c.session.messages.at(-1) }));
            c.callbacks.forEach((cb) => cb({ type: "turn_end" }));
            return;
          }
          c.session.messages.push({
            role: "assistant",
            content: [{ type: "text", text: "[internal monologue] thinking about stuff" }],
            usage: makeUsage(), stopReason: "stop",
          });
          c.callbacks.forEach((cb) => cb({ type: "message_end", message: c.session.messages.at(-1) }));
          c.callbacks.forEach((cb) => cb({ type: "turn_end" }));
        },
      });

      const runner = makeRunner();
      const promise = runner.prompt("hello");
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.text).toBe("real answer");
      // Should have retried at least once
      expect(ctx.session.prompt.mock.calls.length).toBeGreaterThan(1);
      await result.session!.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries when final response is entirely an inline <thinking> block", async () => {
    vi.useFakeTimers();
    try {
      const ctx = makeMockSession({
        promptImpl: async (c) => {
          const promptText = c.session.prompt.mock.lastCall?.[0] as string ?? "";
          if (promptText.includes("No valid text")) {
            c.session.messages.push({
              role: "assistant", content: [{ type: "text", text: "real answer" }],
              usage: makeUsage(), stopReason: "stop",
            });
            c.callbacks.forEach((cb) => cb({ type: "message_end", message: c.session.messages.at(-1) }));
            c.callbacks.forEach((cb) => cb({ type: "turn_end" }));
            return;
          }
          c.session.messages.push({
            role: "assistant",
            content: [{ type: "text", text: "<thinking>only reasoning, nothing to deliver</thinking>" }],
            usage: makeUsage(), stopReason: "stop",
          });
          c.callbacks.forEach((cb) => cb({ type: "message_end", message: c.session.messages.at(-1) }));
          c.callbacks.forEach((cb) => cb({ type: "turn_end" }));
        },
      });

      const runner = makeRunner();
      const promise = runner.prompt("hello");
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.text).toBe("real answer");
      expect(ctx.session.prompt.mock.calls.length).toBeGreaterThan(1);
      await result.session!.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("switches to refusal fallback model when refusal error is detected", async () => {
    const ctx = makeMockSession();
    ctx.session.prompt
      .mockRejectedValueOnce(new Error("invalid_prompt for safety reasons"))
      .mockResolvedValue(undefined);
    ctx.session.messages.push({
      role: "assistant", content: [{ type: "text", text: "done" }],
      usage: makeUsage(), stopReason: "stop",
    });

    const runner = makeRunner();
    const result = await runner.prompt("hello", { refusalFallbackModels: ["anthropic:claude-sonnet-4"] });

    expect(result.refusalFallbackActivated).toBe(true);
    expect(result.refusalFallbackModel).toBe("anthropic:claude-sonnet-4");
    expect(ctx.ensureProviderKey).toHaveBeenCalledWith("anthropic");
    expect(ctx.agent.state.model).toEqual({ provider: "anthropic", id: "claude-sonnet-4" });
  });

  it("switches to refusal fallback when refusal arrives as an error message (stopReason=error)", async () => {
    // Anthropic refusal: prompt resolves, text empty, refusal only in errorMessage.
    const ctx = makeMockSession({
      promptImpl: async (c) => {
        if (c.agent.state.model?.provider === "anthropic") {
          c.session.messages.push({
            role: "assistant", content: [{ type: "text", text: "the real answer" }],
            usage: makeUsage(), stopReason: "stop",
          });
        } else {
          c.session.messages.push({
            role: "assistant", content: [], usage: makeUsage(),
            stopReason: "error",
            errorMessage:
              "API integrators: you can reduce refusals for your users by configuring a fallback model — see https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback",
          });
        }
      },
    });

    const runner = makeRunner();
    const result = await runner.prompt("hello", { refusalFallbackModels: ["anthropic:claude-sonnet-4"] });

    expect(result.refusalFallbackActivated).toBe(true);
    expect(result.refusalFallbackModel).toBe("anthropic:claude-sonnet-4");
    expect(result.text).toBe("the real answer");
    expect(ctx.ensureProviderKey).toHaveBeenCalledWith("anthropic");
    expect(ctx.agent.state.model).toEqual({ provider: "anthropic", id: "claude-sonnet-4" });
  });

  it("does not trigger refusal fallback when a valid answer mentions refusal phrases", async () => {
    // stopReason "stop" body text about Anthropic's docs must not be treated
    // as a refusal — those phrases only count inside an error's errorMessage.
    const ctx = makeMockSession();
    ctx.session.messages.push({
      role: "assistant",
      content: [{ type: "text", text: "See the refusals-and-fallback docs to reduce refusals for your users." }],
      usage: makeUsage(), stopReason: "stop",
    });

    const runner = makeRunner();
    const result = await runner.prompt("hello", { refusalFallbackModels: ["anthropic:claude-sonnet-4"] });

    expect(result.refusalFallbackActivated).toBe(false);
    expect(ctx.session.prompt).toHaveBeenCalledTimes(1);
    expect(ctx.ensureProviderKey).not.toHaveBeenCalledWith("anthropic");
  });

  it("drains steering messages that raced with the agent loop's final poll", async () => {
    // Simulate: agent's final turn_end polled the steering queue when empty,
    // then a steer() arrived and was enqueued into the (now-terminated) agent.
    // session-runner must notice and call agent.continue() to drain it before
    // returning, so the message is not orphaned.
    const ctx = makeMockSession({
      messages: [{ role: "assistant", content: [{ type: "text", text: "first reply" }], usage: makeUsage(), stopReason: "stop" }],
    });

    // First hasPendingMessages() call (after initial session.prompt) reports a
    // queued steer; continue() drains it and appends a follow-up assistant
    // response; the next hasPendingMessages() returns false and the loop exits.
    ctx.agent.hasQueuedMessages
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    ctx.agent.continue.mockImplementation(async () => {
      ctx.session.messages.push({
        role: "user", content: [{ type: "text", text: "slow" }],
      });
      ctx.session.messages.push({
        role: "assistant", content: [{ type: "text", text: "second reply" }],
        usage: makeUsage(), stopReason: "stop",
      });
      ctx.callbacks.forEach((cb) => cb({ type: "message_end", message: ctx.session.messages.at(-1) }));
      ctx.callbacks.forEach((cb) => cb({ type: "turn_end" }));
    });

    const deliveredTexts: string[] = [];
    const runner = makeRunner({ onResponse: (text: string) => { deliveredTexts.push(text); } });
    const result = await runner.prompt("hello");

    expect(ctx.agent.continue).toHaveBeenCalledTimes(1);
    // The late-arriving steer's response is what the user sees last.
    expect(result.text).toBe("second reply");
    expect(deliveredTexts).toContain("second reply");
  });

  it("does not call agent.continue() when no steering is queued", async () => {
    const ctx = makeMockSession({
      messages: [{ role: "assistant", content: [{ type: "text", text: "reply" }], usage: makeUsage(), stopReason: "stop" }],
    });

    const runner = makeRunner();
    await runner.prompt("hello");

    expect(ctx.agent.hasQueuedMessages).toHaveBeenCalled();
    expect(ctx.agent.continue).not.toHaveBeenCalled();
  });

  it("defers toolSet.dispose to session.dispose on success", async () => {
    const dispose = vi.fn(async () => {});
    makeMockSession({
      messages: [{ role: "assistant", content: [{ type: "text", text: "response" }], usage: makeUsage(), stopReason: "stop" }],
      dispose: vi.fn(async () => {}),
    });

    const runner = makeRunner({ toolSet: { tools: [], dispose } });
    const result = await runner.prompt("hello");
    expect(dispose).not.toHaveBeenCalled();
    await result.session!.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("does not double-dispose toolSet when session.dispose is called", async () => {
    const dispose = vi.fn(async () => {});
    makeMockSession({
      messages: [{ role: "assistant", content: [{ type: "text", text: "response" }], usage: makeUsage(), stopReason: "stop" }],
      dispose: vi.fn(async () => {}),
    });

    const runner = makeRunner({ toolSet: { tools: [], dispose } });
    const result = await runner.prompt("hello");
    await result.session!.dispose();
    await result.session!.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("calls toolSet.dispose in finally block when prompt throws", async () => {
    const dispose = vi.fn(async () => {});
    makeMockSession({
      promptImpl: async () => { throw new Error("network failure"); },
    });

    const runner = makeRunner({ toolSet: { tools: [], dispose } });
    await expect(runner.prompt("hello")).rejects.toThrow("network failure");
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("disposes toolSet and session when the provider key preflight fails before prompting", async () => {
    const toolSetDispose = vi.fn(async () => {});
    const sessionDispose = vi.fn(async () => {});
    const ctx = makeMockSession({ dispose: sessionDispose });
    ctx.ensureProviderKey.mockRejectedValue(
      new Error("No API key configured for provider 'openai'. Add it to auth.json."),
    );

    const runner = makeRunner({ toolSet: { tools: [], dispose: toolSetDispose } });
    await expect(runner.prompt("hello")).rejects.toThrow("No API key");
    expect(toolSetDispose).toHaveBeenCalledTimes(1);
    expect(sessionDispose).toHaveBeenCalledTimes(1);
    expect(ctx.session.prompt).not.toHaveBeenCalled();
  });

  it("preserves the primary error and still disposes the session when toolSet cleanup throws", async () => {
    const toolSetDispose = vi.fn(async () => { throw new Error("dispose exploded"); });
    const sessionDispose = vi.fn(async () => {});
    makeMockSession({
      promptImpl: async () => { throw new Error("network failure"); },
      dispose: sessionDispose,
    });

    const runner = makeRunner({ toolSet: { tools: [], dispose: toolSetDispose } });
    await expect(runner.prompt("hello")).rejects.toThrow("network failure");
    expect(toolSetDispose).toHaveBeenCalledTimes(1);
    expect(sessionDispose).toHaveBeenCalledTimes(1);
  });

  it("releases the toolSet when session creation itself fails", async () => {
    const toolSetDispose = vi.fn(async () => {});
    mockCreateAgentSessionForInvocation.mockRejectedValue(new Error("factory blew up"));

    const runner = makeRunner({ toolSet: { tools: [], dispose: toolSetDispose } });
    await expect(runner.prompt("hello")).rejects.toThrow("factory blew up");
    expect(toolSetDispose).toHaveBeenCalledTimes(1);
  });

  it("logs full assistant metadata and preserves long content text/thinking in message_end debug", async () => {
    const longText = "L".repeat(5000);
    const longThinking = "T".repeat(5000);
    const assistantMessage = {
      role: "assistant",
      content: [
        { type: "text", text: longText, textSignature: "sig-text" },
        { type: "thinking", thinking: longThinking, thinkingSignature: "sig-thinking" },
        { type: "toolCall", id: "tool-1", name: "web_search", arguments: { query: "muaddib" }, thoughtSignature: "sig-tool" },
      ],
      usage: makeUsage(3), stopReason: "length",
      api: "openai-responses", provider: "openai", model: "gpt-4o-mini",
      errorMessage: "hit token limit", timestamp: 123, extraField: { nested: true },
    };

    const ctx = makeMockSession({
      promptImpl: async (c) => {
        c.session.messages.push(assistantMessage);
        c.callbacks.forEach((cb) => cb({ type: "turn_end" }));
        c.callbacks.forEach((cb) => cb({ type: "message_end", message: assistantMessage }));
      },
    });
    const unsubscribe = vi.fn();
    ctx.session.subscribe = vi.fn((cb: any) => { ctx.callbacks.push(cb); return unsubscribe; });

    const logger = defaultLogger();
    const runner = makeRunner({ logger, llmDebugMaxChars: 20_000 });
    await runner.prompt("hello");

    const responseLogCall = logger.debug.mock.calls.find(
      (args) => args[0] === "llm_io response agent_stream",
    );
    expect(responseLogCall).toBeDefined();

    const payload = JSON.parse(String(responseLogCall?.[1]));
    expect(payload.api).toBe("openai-responses");
    expect(payload.usage.totalTokens).toBe(15);
    expect(payload.usage.cost.total).toBe(3);
    expect(payload.errorMessage).toBe("hit token limit");
    expect(payload.extraField).toEqual({ nested: true });
    expect(payload.content[0].text).toBe(longText);
    expect(payload.content[0].textSignature).toBe("sig-text");
    expect(payload.content[1].thinking).toBe(longThinking);
    expect(payload.content[1].thinkingSignature).toBe("sig-thinking");
    expect(payload.content[2].thoughtSignature).toBe("sig-tool");
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it("passes the system prompt to the session as cache-tier parts", async () => {
    makeMockSession({
      messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }], usage: makeUsage(), stopReason: "stop" }],
    });

    const runner = makeRunner({
      systemPrompt: "base prompt",
      systemPromptRunContext: "Current time: 2026-11-04 12:00 UTC.",
      toolSet: {
        tools: [],
        systemPromptSuffix: "Filesystem: /workspace persists.",
        systemPromptRunContext: "Your working directory in this session: /workspace/.sessions/session-abc",
      },
    });
    await runner.prompt("hello");

    const calledWith = mockCreateAgentSessionForInvocation.mock.calls[0]![0] as { systemPrompt: unknown };
    expect(calledWith.systemPrompt).toEqual({
      mode: "base prompt",
      arc: "Filesystem: /workspace persists.",
      run: "Your working directory in this session: /workspace/.sessions/session-abc\n\nCurrent time: 2026-11-04 12:00 UTC.",
    });
  });

  it("passes system prompt unchanged when toolSet has no systemPromptSuffix", async () => {
    makeMockSession({
      messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }], usage: makeUsage(), stopReason: "stop" }],
    });

    const runner = makeRunner({ systemPrompt: "base prompt", toolSet: { tools: [] } });
    await runner.prompt("hello");

    const calledWith = mockCreateAgentSessionForInvocation.mock.calls[0]![0] as { systemPrompt: unknown };
    expect(calledWith.systemPrompt).toEqual({ mode: "base prompt" });
  });

  it("fires onResponse for every non-empty assistant text including the final one", async () => {
    const deliveredTexts: string[] = [];
    makeMockSession({
      promptImpl: async (c) => {
        emitAssistantResponse(c, "Let me search for that.", { stopReason: "tool_use", withToolCall: { name: "web_search" } });
        emitAssistantResponse(c, "Here is the final answer.");
      },
    });

    const runner = makeRunner({ onResponse: (text: string) => { deliveredTexts.push(text); } });
    const result = await runner.prompt("hello");

    expect(deliveredTexts).toEqual(["Let me search for that.", "Here is the final answer."]);
    expect(result.text).toBe("Here is the final answer.");
  });

  it("delivers <status> text when the turn also calls tools, and drops it from the final answer", async () => {
    const deliveredTexts: string[] = [];
    const ctx = makeMockSession({
      promptImpl: async (c) => {
        emitAssistantResponse(c, "<status>Searching for the paper.</status>", {
          stopReason: "toolUse", withToolCall: { name: "web_search" },
        });
        // Monologue-only tool turn: nothing user-visible, so it must not
        // advance the progress-nudge backoff.
        emitAssistantResponse(c, "<thinking>Which result is the v2 preprint?</thinking>", {
          stopReason: "toolUse", withToolCall: { name: "web_search" },
        });
        emitAssistantResponse(c, "<status>Found it, answering now.</status>\n\nkanzure: here is the answer.");
      },
    });

    const delivered: Array<{ text: string; interim: boolean }> = [];
    const runner = makeRunner({
      onResponse: (text: string, meta: { interim: boolean }) => {
        deliveredTexts.push(text);
        delivered.push({ text, interim: meta.interim });
      },
    });
    const result = await runner.prompt("hello");

    expect(deliveredTexts).toEqual([
      "Searching for the paper.",
      "<thinking>Which result is the v2 preprint?</thinking>",
      "kanzure: here is the answer.",
    ]);
    expect(delivered.map((d) => d.interim)).toEqual([true, true, false]);
    expect(ctx.responseTracker.responseCount).toBe(2);
    expect(result.text).toBe("kanzure: here is the answer.");
  });

  it("falls back to the <status> text when a final answer contains nothing else, flagged interim", async () => {
    const delivered: Array<{ text: string; interim: boolean }> = [];
    makeMockSession({
      promptImpl: async (c) => {
        emitAssistantResponse(c, "<status>All done, nothing else to add.</status>");
      },
    });

    const runner = makeRunner({
      onResponse: (text: string, meta: { interim: boolean }) => { delivered.push({ text, interim: meta.interim }); },
    });
    const result = await runner.prompt("hello");

    // Delivered (silence would be worse) but marked interim so buffering
    // callers (quiet/proactive mode) never publish it as an answer.
    expect(delivered).toEqual([{ text: "All done, nothing else to add.", interim: true }]);
    expect(result.text).toBe("All done, nothing else to add.");
  });

  it("treats thinking+status with no answer as status-only, keeping the thinking", async () => {
    const delivered: Array<{ text: string; interim: boolean }> = [];
    makeMockSession({
      promptImpl: async (c) => {
        emitAssistantResponse(c, "<thinking>Checked; nothing to report.</thinking><status>No update.</status>");
      },
    });

    const runner = makeRunner({
      onResponse: (text: string, meta: { interim: boolean }) => { delivered.push({ text, interim: meta.interim }); },
    });
    const result = await runner.prompt("hello");

    // Status survives (otherwise the completion looks empty and we retry for
    // 85s), thinking survives for monologue persistence, flagged interim.
    expect(delivered).toEqual([{
      text: "<thinking>Checked; nothing to report.</thinking>\nNo update.",
      interim: true,
    }]);
    expect(result.text).toBe("No update.");
  });

  it("keeps the interim flag on a status-only response delivered without message_end", async () => {
    const delivered: Array<{ text: string; interim: boolean }> = [];
    makeMockSession({
      promptImpl: async (c) => {
        c.session.messages.push({
          role: "assistant", content: [{ type: "text", text: "<status>Still digging.</status>" }],
          usage: makeUsage(), stopReason: "stop",
        });
        c.callbacks.forEach((cb) => cb({ type: "turn_end" }));
      },
    });

    const runner = makeRunner({
      onResponse: (text: string, meta: { interim: boolean }) => { delivered.push({ text, interim: meta.interim }); },
    });
    const result = await runner.prompt("hello");

    expect(delivered).toEqual([{ text: "Still digging.", interim: true }]);
    expect(result.text).toBe("Still digging.");
  });

  it("delivers final assistant text even if message_end is missing", async () => {
    const deliveredTexts: string[] = [];
    makeMockSession({
      promptImpl: async (c) => {
        c.session.messages.push({
          role: "assistant", content: [{ type: "text", text: "Final without message_end." }],
          usage: makeUsage(), stopReason: "stop",
        });
        c.callbacks.forEach((cb) => cb({ type: "turn_end" }));
      },
    });

    const runner = makeRunner({ onResponse: (text: string) => { deliveredTexts.push(text); } });
    const result = await runner.prompt("hello");

    expect(result.text).toBe("Final without message_end.");
    expect(deliveredTexts).toEqual(["Final without message_end."]);
  });

  it("awaits async onResponse delivery before prompt resolves", async () => {
    vi.useFakeTimers();
    try {
      const deliveredTexts: string[] = [];
      makeMockSession({
        promptImpl: async (c) => { emitAssistantResponse(c, "Delayed response."); },
      });

      const runner = makeRunner({
        onResponse: async (text: string) => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          deliveredTexts.push(text);
        },
      });

      const promptPromise = runner.prompt("hello");
      await vi.runAllTicks();

      let settled = false;
      void promptPromise.then(() => { settled = true; });

      await vi.runAllTicks();
      expect(settled).toBe(false);
      expect(deliveredTexts).toEqual([]);

      await vi.advanceTimersByTimeAsync(25);
      const result = await promptPromise;

      expect(result.text).toBe("Delayed response.");
      expect(deliveredTexts).toEqual(["Delayed response."]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not fire onResponse for whitespace-only assistant texts", async () => {
    const deliveredTexts: string[] = [];
    makeMockSession({
      promptImpl: async (c) => {
        // Turn 1: whitespace-only text + tool call
        c.session.messages.push({
          role: "assistant", content: [{ type: "text", text: "   " }],
          usage: makeUsage(), stopReason: "tool_use",
        });
        c.callbacks.forEach((cb) => cb({ type: "message_end", message: c.session.messages.at(-1) }));
        c.callbacks.forEach((cb) => cb({ type: "tool_execution_start", toolName: "bash", args: {} }));
        c.callbacks.forEach((cb) => cb({ type: "tool_execution_end", toolName: "bash", isError: false, result: "ok" }));
        c.callbacks.forEach((cb) => cb({ type: "turn_end" }));
        // Turn 2: final response
        emitAssistantResponse(c, "Done.");
      },
    });

    const runner = makeRunner({ onResponse: (text: string) => { deliveredTexts.push(text); } });
    const result = await runner.prompt("hello");

    expect(deliveredTexts).toEqual(["Done."]);
    expect(result.text).toBe("Done.");
  });

  it("does not fire onResponse for session reuse (e.g. memory update) after main prompt returns", async () => {
    const deliveredTexts: string[] = [];
    const logger = defaultLogger();
    const ctx = makeMockSession({
      promptImpl: async (c) => { emitAssistantResponse(c, "Main response."); },
    });

    const runner = makeRunner({ logger, onResponse: (text: string) => { deliveredTexts.push(text); } });
    const result = await runner.prompt("hello");

    expect(deliveredTexts).toEqual(["Main response."]);

    // Simulate memory update: reuse the returned session for a follow-up prompt.
    ctx.session.prompt.mockImplementation(async () => { emitAssistantResponse(ctx, "Memory updated.", { usageMultiplier: 3 }); });
    const reply = await result.followUp!("update memory");

    expect(reply).toBe("Memory updated.");
    expect(ctx.session.prompt).toHaveBeenLastCalledWith("update memory");
    expect(deliveredTexts).toEqual(["Main response."]);
    const infoArgs = logger.info.mock.calls.map((c: any[]) => c[0]);
    expect(infoArgs).toContain("Suppressing post-response text");
    // The follow-up gets headroom past an exhausted session budget.
    expect(ctx.bumpSessionLimits).toHaveBeenCalled();
  });

  it("followUp reports no reply when the follow-up prompt produced no new assistant message", async () => {
    const ctx = makeMockSession({
      promptImpl: async (c) => { emitAssistantResponse(c, "Main response."); },
    });
    const runner = makeRunner({});
    const result = await runner.prompt("hello");

    ctx.session.prompt.mockImplementation(async () => {});
    expect(await result.followUp!("update memory")).toBeNull();
  });

  it("followUp caps the thinking level only where the change keeps the prompt cache", async () => {
    // pi-ai records providerThinkingLevel on a reply when it sent the level as a
    // per-message marker; otherwise a change alters the top-level setting.
    const cases: Array<{ marker?: string; level: string; expected: string }> = [
      { marker: "high", level: "high", expected: "low" },
      // A cap never raises the level.
      { marker: "minimal", level: "minimal", expected: "minimal" },
      { level: "high", expected: "high" },
    ];
    for (const { marker, level, expected } of cases) {
      const ctx = makeMockSession({
        promptImpl: async (c) => {
          emitAssistantResponse(c, "Main response.");
          if (marker) c.session.messages.at(-1).providerThinkingLevel = marker;
        },
      });
      ctx.session.thinkingLevel = level;
      ctx.session.setThinkingLevel = vi.fn((l: string) => { ctx.session.thinkingLevel = l; });
      const result = await makeRunner({}).prompt("hello");

      await result.followUp!("summarize tools", { maxThinkingLevel: "low" });
      expect(ctx.session.thinkingLevel).toBe(expected);
    }
  });


  it("appends refusal fallback suffix to messages after fallback activates", async () => {
    const deliveredTexts: string[] = [];
    let promptCount = 0;
    makeMockSession({
      promptImpl: async (c) => {
        promptCount += 1;
        const text = promptCount === 1
          ? '{"is_refusal": true, "reason": "content policy"}'
          : "The real answer.";
        emitAssistantResponse(c, text);
      },
    });

    const runner = makeRunner({ onResponse: (text: string) => { deliveredTexts.push(text); } });
    const result = await runner.prompt("hello", { refusalFallbackModels: ["anthropic:claude-sonnet-4"] });

    expect(deliveredTexts[0]).not.toContain("[refusal fallback");
    expect(deliveredTexts[1]).toContain("[refusal fallback to claude-sonnet-4]");
    expect(result.text).toBe("The real answer.");
    expect(result.refusalFallbackActivated).toBe(true);
  });

  it("passes overloadFallbackModels to the factory and annotates responses once the fallback kicks in", async () => {
    const deliveredTexts: string[] = [];
    makeMockSession({
      promptImpl: async (c) => {
        emitAssistantResponse(c, "Checking.", { withToolCall: { name: "web_search" } });
        // pi auto-retry of a 429: the factory switched to the fallback first.
        c.overloadFallbackModel = "openrouter:x-ai/grok-4.7#xai/zdr";
        c.callbacks.forEach((cb) => cb({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "429" }));
        c.callbacks.forEach((cb) => cb({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 4000, errorMessage: "429" }));
        emitAssistantResponse(c, "The real answer.");
      },
    });

    const runner = makeRunner({ onResponse: (text: string) => { deliveredTexts.push(text); } });
    const result = await runner.prompt("hello", { overloadFallbackModels: ["openrouter:x-ai/grok-4.7#xai/zdr"] });

    expect(mockCreateAgentSessionForInvocation.mock.calls[0][0]).toMatchObject({
      overloadFallbackModels: ["openrouter:x-ai/grok-4.7#xai/zdr"],
    });
    expect(deliveredTexts).toEqual(["Checking.", "The real answer. [overload fallback to x-ai/grok-4.7]"]);
    expect(result.text).toBe("The real answer.");
  });

  it("does not mistake an answer discussing provider safety errors for a refusal", async () => {
    const ctx = makeMockSession({
      promptImpl: async (c) => {
        emitAssistantResponse(
          c,
          "The API error Invalid prompt: access limited for safety reasons means your request was filtered.",
        );
      },
    });

    const runner = makeRunner();
    const result = await runner.prompt("hello", { refusalFallbackModels: ["anthropic:claude-sonnet-4"] });

    expect(result.refusalFallbackActivated).toBe(false);
    expect(ctx.session.prompt).toHaveBeenCalledTimes(1);
  });

  it("normalizes a thrown provider refusal into a refusal error when no fallback is configured", async () => {
    const ctx = makeMockSession({
      promptImpl: async () => {
        throw new Error("400 This content was flagged for possible cybersecurity risk.");
      },
    });

    const runner = makeRunner();
    await expect(runner.prompt("hello")).rejects.toThrow(
      "Model refused the request: 400 This content was flagged for possible cybersecurity risk.",
    );
    expect(ctx.session.prompt).toHaveBeenCalledTimes(1);
  });

  it("fails with the refusal reason when the fallback model refuses too", async () => {
    const ctx = makeMockSession({
      messages: [{
        role: "assistant", content: [], usage: makeUsage(), stopReason: "error",
        errorMessage: "The model refused to complete the request.",
      }],
    });

    const runner = makeRunner();
    await expect(
      runner.prompt("hello", { refusalFallbackModels: ["anthropic:claude-sonnet-4"] }),
    ).rejects.toThrow("Model refused the request: The model refused to complete the request.");
    // Original prompt + one fallback-model attempt, then no empty-completion retries.
    expect(ctx.session.prompt).toHaveBeenCalledTimes(2);
  });

  it("walks the refusal fallback chain until a model answers", async () => {
    const deliveredTexts: string[] = [];
    const REFUSAL = "The model refused to complete the request.";
    const ctx = makeMockSession({
      promptImpl: async (c) => {
        // Primary (null model) and first fallback refuse; second fallback answers.
        if (c.agent.state.model?.id === "kimi-k3") {
          emitAssistantResponse(c, "the real answer");
          return;
        }
        c.session.messages.push({
          role: "assistant", content: [], usage: makeUsage(), stopReason: "error", errorMessage: REFUSAL,
        });
      },
    });

    const runner = makeRunner({ onResponse: (text: string) => { deliveredTexts.push(text); } });
    const result = await runner.prompt("hello", {
      refusalFallbackModels: ["anthropic:claude-opus-5", "openrouter:kimi-k3"],
    });

    expect(result.text).toBe("the real answer");
    expect(result.refusalFallbackActivated).toBe(true);
    expect(result.refusalFallbackModel).toBe("openrouter:kimi-k3");
    expect(ctx.session.prompt).toHaveBeenCalledTimes(3);
    expect(ctx.ensureProviderKey.mock.calls.map((c) => c[0])).toEqual(["openai", "anthropic", "openrouter"]);
    expect(ctx.agent.state.model).toEqual({ provider: "openrouter", id: "kimi-k3" });
    expect(deliveredTexts).toHaveLength(1);
    expect(deliveredTexts[0]).toContain("[refusal fallback to claude-opus-5]");
    expect(deliveredTexts[0]).toContain("[refusal fallback to kimi-k3]");
  });

  it("treats an OpenRouter-wrapped xAI permission-denied error as a refusal, not an empty completion", async () => {
    const XAI_REFUSAL =
      '403: {"message":"Provider returned error","code":403,"metadata":{"raw":"{\\"code\\":\\"permission-denied\\",\\"error\\":\\"I can\'t help with that request.\\"}","provider_name":"xAI","is_byok":false}} ; {"code":"permission-denied","error":"I can\'t help with that request."}';
    const ctx = makeMockSession({
      promptImpl: async (c) => {
        if (c.agent.state.model?.id === "kimi-k3") {
          emitAssistantResponse(c, "the real answer");
          return;
        }
        c.session.messages.push({
          role: "assistant", content: [], usage: makeUsage(), stopReason: "error", errorMessage: XAI_REFUSAL,
        });
      },
    });

    const runner = makeRunner();
    const result = await runner.prompt("hello", { refusalFallbackModels: ["openrouter:kimi-k3"] });

    expect(result.text).toBe("the real answer");
    expect(result.refusalFallbackModel).toBe("openrouter:kimi-k3");
    // Primary + fallback only — no empty-completion retry of the refusing model.
    expect(ctx.session.prompt).toHaveBeenCalledTimes(2);
  });

  it("falls back on a content_filter refusal without delivering its body text", async () => {
    const deliveredTexts: string[] = [];
    makeMockSession({
      promptImpl: async (c) => {
        if (c.agent.state.model?.id === "kimi-k3") {
          emitAssistantResponse(c, "the real answer");
          return;
        }
        // Live shape: mimo via OpenRouter (Novita) streams boilerplate text, then
        // finish_reason content_filter, which pi-ai maps to stopReason "error".
        c.session.messages.push({
          role: "assistant",
          content: [{ type: "text", text: "The request was rejected because it was considered high risk" }],
          usage: makeUsage(), stopReason: "error", errorMessage: "Provider finish_reason: content_filter",
        });
        c.callbacks.forEach((cb) => cb({ type: "message_end", message: c.session.messages.at(-1) }));
      },
    });

    const runner = makeRunner({ onResponse: (text: string) => { deliveredTexts.push(text); } });
    const result = await runner.prompt("hello", { refusalFallbackModels: ["openrouter:kimi-k3"] });

    expect(result.text).toBe("the real answer");
    expect(result.refusalFallbackModel).toBe("openrouter:kimi-k3");
    expect(deliveredTexts).toEqual(["the real answer [refusal fallback to kimi-k3]"]);
  });

  it("fails with the refusal reason when every model in the fallback chain refuses", async () => {
    const ctx = makeMockSession({
      messages: [{
        role: "assistant", content: [], usage: makeUsage(), stopReason: "error",
        errorMessage: "The model refused to complete the request.",
      }],
    });

    const runner = makeRunner();
    await expect(
      runner.prompt("hello", { refusalFallbackModels: ["anthropic:claude-opus-5", "openrouter:kimi-k3"] }),
    ).rejects.toThrow("Model refused the request: The model refused to complete the request.");
    expect(ctx.session.prompt).toHaveBeenCalledTimes(3);
    expect(ctx.agent.state.model).toEqual({ provider: "openrouter", id: "kimi-k3" });
  });

  it("stops retrying as soon as an empty-completion retry turns into a refusal", async () => {
    vi.useFakeTimers();
    try {
      let promptCount = 0;
      const ctx = makeMockSession({
        messages: [{
          role: "assistant", content: [], usage: makeUsage(), stopReason: "error",
          errorMessage: "503 overloaded",
        }],
      });
      ctx.session.prompt.mockImplementation(async () => {
        promptCount += 1;
        if (promptCount >= 2) {
          ctx.session.messages[0].errorMessage = "This content was flagged for possible cybersecurity risk.";
        }
      });

      const runner = makeRunner();
      const promise = runner.prompt("hello");
      const assertion = expect(promise).rejects.toThrow(
        "Model refused the request: This content was flagged for possible cybersecurity risk.",
      );
      await vi.runAllTimersAsync();
      await assertion;
      // First prompt + one retry that surfaced the refusal; remaining retries skipped.
      expect(ctx.session.prompt).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers text from earlier message when last assistant message is aborted/empty", async () => {
    makeMockSession({
      messages: [
        { role: "assistant", content: [{ type: "text", text: "the real answer" }], usage: makeUsage(), stopReason: "stop" },
        { role: "user", content: [{ type: "text", text: "<meta>iteration limit</meta>" }] },
        { role: "assistant", content: [], usage: makeUsage(), stopReason: "aborted", errorMessage: "Request was aborted." },
      ],
    });

    const runner = makeRunner();
    const result = await runner.prompt("hello");
    expect(result.text).toBe("the real answer");
  });

  it("throws when completion remains empty after retries", async () => {
    vi.useFakeTimers();
    try {
      makeMockSession({
        messages: [{ role: "assistant", content: [{ type: "text", text: "   " }], usage: makeUsage(), stopReason: "stop" }],
      });

      const runner = makeRunner();
      const promise = runner.prompt("hello");
      const assertion = expect(promise).rejects.toThrow("Agent produced empty completion after 3 retries.");
      await vi.runAllTimersAsync();
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['402: {"message":"This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 966."}'],
    ["402 Payment Required"],
    ["Account has insufficient credits"],
    // Anthropic (HTTP 400)
    ['400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."},"request_id":"req_011"}'],
    // OpenAI (HTTP 429 insufficient_quota)
    ['429 {"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}'],
    // DeepSeek (HTTP 402)
    ['402 {"error":{"message":"Insufficient Balance","type":"unknown_error"}}'],
    // Message-only variants (no leading status) for each new signature.
    ["Insufficient Balance"],
    ["insufficient_quota"],
    ["You exceeded your current quota"],
    ["Your credit balance is too low"],
  ])("throws an actionable out-of-credits error without retrying (%s)", async (errorMessage) => {
    const ctx = makeMockSession({
      messages: [{
        role: "assistant", content: [], usage: makeUsage(), stopReason: "error", errorMessage,
        model: "claude-opus-4",
      }],
    });

    const runner = makeRunner();
    await expect(runner.prompt("hello")).rejects.toThrow(
      "claude-opus-4 is currently out of credits, consider switching mode (send me !h for more info about modes)",
    );
    // No empty-completion retry prompt was issued.
    expect(ctx.session.prompt).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request."],
    ["The model refused to complete the request."],
    ['400 {"error":{"message":"Invalid prompt: we\'ve limited access to this content for safety reasons.","type":"invalid_prompt"}}'],
  ])("throws a refusal error without retrying when no fallback model is configured (%s)", async (errorMessage) => {
    const ctx = makeMockSession({
      messages: [{
        role: "assistant", content: [], usage: makeUsage(), stopReason: "error", errorMessage,
      }],
    });

    const runner = makeRunner();
    await expect(runner.prompt("hello")).rejects.toThrow(`Model refused the request: ${errorMessage}`);
    // No empty-completion retry prompt was issued.
    expect(ctx.session.prompt).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["429 Too Many Requests"],
    ['{"error":{"message":"Rate limit exceeded","type":"rate_limit_error"}}'],
    ["500 Internal Server Error (request 40201)"],
    ["Provider finish_reason: error (native_finish_reason: MALFORMED_FUNCTION_CALL)"],
  ])("still retries transient errors that are not billing failures (%s)", async (errorMessage) => {
    vi.useFakeTimers();
    try {
      const ctx = makeMockSession({
        messages: [{
          role: "assistant", content: [], usage: makeUsage(), stopReason: "error", errorMessage,
        }],
      });

      const logger = defaultLogger();
      const onResponse = vi.fn();
      const runner = makeRunner({ logger, onResponse });
      const promise = runner.prompt("hello");
      const assertion = expect(promise).rejects.toThrow("Agent produced empty completion after 3 retries.");
      await vi.runAllTimersAsync();
      await assertion;
      expect(ctx.session.prompt).toHaveBeenCalledTimes(4);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(errorMessage));
      expect(onResponse.mock.calls[0]?.[0]).toContain(errorMessage);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws the out-of-credits error when the billing failure first appears on the final retry", async () => {
    vi.useFakeTimers();
    try {
      let promptCount = 0;
      const ctx = makeMockSession({
        messages: [{ role: "assistant", content: [], usage: makeUsage(), stopReason: "error", errorMessage: "503 overloaded" }],
        promptImpl: async (c) => {
          promptCount += 1;
          if (promptCount === 4) {
            c.session.messages.push({
              role: "assistant", content: [], usage: makeUsage(), stopReason: "error",
              errorMessage: "402 Insufficient credits", model: "gpt-5",
            });
          }
        },
      });

      const runner = makeRunner();
      const promise = runner.prompt("hello");
      const assertion = expect(promise).rejects.toThrow("gpt-5 is currently out of credits");
      await vi.runAllTimersAsync();
      await assertion;
      expect(ctx.session.prompt).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries when share_artifact URL is missing from response", async () => {
    let promptCount = 0;
    const artifactUrl = "https://example.com/artifacts/?abc123.csv";
    makeMockSession({
      promptImpl: async (c) => {
        promptCount += 1;
        if (promptCount === 1) {
          emitToolResult(c, "share_artifact", `Artifact shared: ${artifactUrl}`);
          emitAssistantResponse(c, "Here is your report.");
        } else {
          emitAssistantResponse(c, `Here is your report: ${artifactUrl}`);
        }
      },
    });

    const deliveredTexts: string[] = [];
    const runner = makeRunner({ onResponse: (text: string) => { deliveredTexts.push(text); } });
    const result = await runner.prompt("generate report");

    expect(result.text).toBe(`Here is your report: ${artifactUrl}`);
    expect(deliveredTexts).toEqual([`Here is your report: ${artifactUrl}`]);
    expect(promptCount).toBe(2);
    const retryCall = (result.session!.prompt as any).mock.calls[1];
    expect(retryCall[0]).toContain(artifactUrl);
    expect(retryCall[0]).toContain("Missing URL");
    await result.session!.dispose();
  });

  it("retries when generate_image URL is missing from response", async () => {
    let promptCount = 0;
    const artifactUrl = "https://example.com/artifacts/?img42.png";
    makeMockSession({
      promptImpl: async (c) => {
        promptCount += 1;
        if (promptCount === 1) {
          emitToolResult(c, "generate_image", `Generated image: ${artifactUrl} (you must mention to the user explicitly)`);
          emitAssistantResponse(c, "I generated an image for you!");
        } else {
          emitAssistantResponse(c, `Here is the image: ${artifactUrl}`);
        }
      },
    });

    const runner = makeRunner();
    const result = await runner.prompt("draw a cat");

    expect(result.text).toBe(`Here is the image: ${artifactUrl}`);
    expect(promptCount).toBe(2);
    await result.session!.dispose();
  });

  it("only enforces the last artifact URL, not earlier ones", async () => {
    let promptCount = 0;
    const firstUrl = "https://example.com/artifacts/?first.csv";
    const lastUrl = "https://example.com/artifacts/?last.png";
    makeMockSession({
      promptImpl: async (c) => {
        promptCount += 1;
        emitToolResult(c, "share_artifact", `Artifact shared: ${firstUrl}`);
        emitToolResult(c, "generate_image", `Generated image: ${lastUrl} (you must mention to the user explicitly)`);
        // Response includes only the last URL, not the first — should be fine
        emitAssistantResponse(c, `Here is the image: ${lastUrl}`);
      },
    });

    const runner = makeRunner();
    const result = await runner.prompt("generate stuff");

    expect(result.text).toBe(`Here is the image: ${lastUrl}`);
    expect(promptCount).toBe(1); // No retry needed
    await result.session!.dispose();
  });

  it("final-turn-only (quiet) runs: a NULL withdrawal cancels a pending artifact-URL retry", async () => {
    let promptCount = 0;
    const artifactUrl = "https://example.com/artifacts/?q1.png";
    makeMockSession({
      promptImpl: async (c) => {
        promptCount += 1;
        emitToolResult(c, "share_artifact", `Artifact shared: ${artifactUrl}`);
        emitAssistantResponse(c, "Here is the image.");
        // A steered message made the (unsent) draft redundant.
        emitAssistantResponse(c, "NULL");
      },
    });

    const deliveredTexts: string[] = [];
    const runner = makeRunner({ finalTurnOnly: true, onResponse: (text: string) => { deliveredTexts.push(text); } });
    const result = await runner.prompt("draw");

    expect(promptCount).toBe(1);
    expect(deliveredTexts).toEqual(["NULL"]);
    await result.session!.dispose();
  });

  it("does not retry when share_artifact URL is already in response", async () => {
    let promptCount = 0;
    const artifactUrl = "https://example.com/artifacts/?xyz789.txt";
    makeMockSession({
      promptImpl: async (c) => {
        promptCount += 1;
        emitToolResult(c, "share_artifact", `Artifact shared: ${artifactUrl}`);
        emitAssistantResponse(c, `Here is your file: ${artifactUrl}`);
      },
    });

    const runner = makeRunner();
    const result = await runner.prompt("get file");

    expect(result.text).toBe(`Here is your file: ${artifactUrl}`);
    expect(promptCount).toBe(1);
    await result.session!.dispose();
  });

  it("keeps original response when artifact URL retry produces empty text", async () => {
    let promptCount = 0;
    const artifactUrl = "https://example.com/artifacts/?def456.png";
    makeMockSession({
      promptImpl: async (c) => {
        promptCount += 1;
        if (promptCount === 1) {
          emitToolResult(c, "share_artifact", `Artifact shared: ${artifactUrl}`);
          emitAssistantResponse(c, "Here is the image.");
        } else {
          emitAssistantResponse(c, "   ");
        }
      },
    });

    const deliveredTexts: string[] = [];
    const runner = makeRunner({ onResponse: (text: string) => { deliveredTexts.push(text); } });
    const result = await runner.prompt("generate image");

    expect(result.text).toBe("Here is the image.");
    expect(deliveredTexts).toEqual(["Here is the image."]);
    await result.session!.dispose();
  });

  it.each([
    { response: "NULL", expected: "NULL", desc: "NULL sentinel is not decorated" },
    { response: "Here is the analysis.", expected: "Here is the analysis. [vision fallback to kimi-k2.5]", desc: "normal response gets suffix" },
  ])("vision fallback suffix: $desc", async ({ response, expected }) => {
    vi.useFakeTimers();
    try {
      const deliveredTexts: string[] = [];
      makeMockSession({
        visionFallbackActivated: true,
        promptImpl: async (c) => {
          emitAssistantResponse(c, response, { withToolCall: { name: "read" } });
        },
      });

      const runner = makeRunner({
        onResponse: async (text: string) => { deliveredTexts.push(text); },
      });
      const promise = runner.prompt("hello", { visionFallbackModel: "moonshotai:kimi-k2.5" });
      await vi.runAllTimersAsync();
      await promise;
      expect(deliveredTexts).toEqual([expected]);
    } finally {
      vi.useRealTimers();
    }
  });
});
