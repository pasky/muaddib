import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  checkUserBudget,
  resolveCostPolicyConfig,
  shouldEmitQuotaWarning,
  readQuotaWarningTs,
  applyUserPolicyOverride,
} from "../src/cost/cost-policy.js";
import { payableModelSpec, remapToOpenRouter } from "../src/cost/model-remap.js";
import { fetchOpenRouterEndpoints, resolveProviderOverrideModel } from "../src/models/provider-overrides.js";
import { REMOTE_CATALOG_REFRESH_INTERVAL_MS } from "../src/models/remote-catalog.js";
import { LLM_CALL_TYPE, isLlmCallType } from "../src/cost/llm-call-type.js";
import { UserCostLedger } from "../src/cost/user-cost-ledger.js";
import { AuthStore } from "../src/auth/auth-store.js";

import { adoptRenamedUserArc, buildUserArc, UserKeyStore } from "../src/cost/user-key-store.js";
import { UserPolicyStore } from "../src/cost/user-policy-store.js";
import { buildArc } from "../src/rooms/message.js";

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), "muaddib-cost-test-"));
}

describe("remapToOpenRouter", () => {
  it("remaps provider:model specs to OpenRouter equivalents", () => {
    expect(remapToOpenRouter("anthropic:claude-sonnet-4")).toBe(
      "openrouter:anthropic/claude-sonnet-4",
    );
    expect(remapToOpenRouter("openai:gpt-4o-mini")).toBe(
      "openrouter:openai/gpt-4o-mini",
    );
  });

  it("maps Radius models, whose ids carry no lab, to the OpenRouter id", () => {
    expect(remapToOpenRouter("radius:gemini-4-neon")).toBe("openrouter:google/gemini-4-neon");
    expect(remapToOpenRouter("radius:claude-opus-4-8")).toBe("openrouter:anthropic/claude-opus-4.8");
    expect(remapToOpenRouter("radius:gpt-image-2.6-sunburst")).toBe("openrouter:openai/gpt-image-2.6-sunburst");
    expect(remapToOpenRouter("radius:grok-4.7#xai/zdr")).toBe("openrouter:x-ai/grok-4.7#xai/zdr");
    expect(() => remapToOpenRouter("radius:no-such-model")).toThrow("No OpenRouter equivalent for 'radius:no-such-model'");
  });

  it("payableModelSpec moves only Radius models, and only for BYOK stores", () => {
    const operator = AuthStore.inMemory();
    const byok = operator.withOpenRouterOverride("sk-or-v1-user");
    expect(payableModelSpec("radius:gemini-4-neon", operator)).toBe("radius:gemini-4-neon");
    expect(payableModelSpec("radius:gemini-4-neon", byok)).toBe("openrouter:google/gemini-4-neon");
    expect(payableModelSpec("anthropic:claude-opus-5-6", byok)).toBe("anthropic:claude-opus-5-6");
  });

  it("leaves OpenRouter specs unchanged", () => {
    expect(remapToOpenRouter("openrouter:anthropic/claude-sonnet-4")).toBe(
      "openrouter:anthropic/claude-sonnet-4",
    );
  });
});

describe("resolveProviderOverrideModel normalizes version separators", () => {
  it("resolves anthropic/claude-opus-4-6 via dot normalization", () => {
    // The static registry has "anthropic/claude-opus-4.6" (with dot),
    // but BYOK remap produces "anthropic/claude-opus-4-6" (with hyphen).
    const model = resolveProviderOverrideModel("openrouter", "anthropic/claude-opus-4-6");
    expect(model).toBeDefined();
    expect(model!.id).toBe("anthropic/claude-opus-4.6");
  });

  it("resolves exact match without normalization", () => {
    const model = resolveProviderOverrideModel("openrouter", "anthropic/claude-opus-4.6");
    expect(model).toBeDefined();
    expect(model!.id).toBe("anthropic/claude-opus-4.6");
  });

  it("does not mangle non-version hyphens", () => {
    // gpt-4o-mini has no digit-hyphen-digit, so normalization is a no-op
    const model = resolveProviderOverrideModel("openrouter", "openai/gpt-4o-mini");
    expect(model).toBeDefined();
    expect(model!.id).toBe("openai/gpt-4o-mini");
  });
});

describe("resolveProviderOverrideModel uses per-endpoint pricing", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("picks the endpoint matching providerRouting[0] tag even when top-level /models pricing is 0", async () => {
    // Simulates the kimi-k2.6 case: top-level /models lists prompt=0 (because Parasail is 0),
    // but moonshotai/int4 endpoint has real pricing.
    const endpointsPayload = {
      data: {
        id: "moonshotai/kimi-k2.6",
        architecture: { input_modalities: ["text", "image"] },
        endpoints: [
          {
            tag: "parasail/int4",
            provider_name: "Parasail",
            context_length: 262144,
            max_completion_tokens: 262144,
            supported_parameters: ["include_reasoning", "tools"],
            status: -2,
            pricing: { prompt: "0", completion: "0" },
          },
          {
            tag: "moonshotai/int4",
            provider_name: "Moonshot AI",
            context_length: 262144,
            max_completion_tokens: null,
            supported_parameters: ["include_reasoning", "tools"],
            status: 0,
            pricing: {
              prompt: "0.00000095",
              completion: "0.000004",
              input_cache_read: "0.00000016",
            },
          },
        ],
      },
    };
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => endpointsPayload,
    }));
    vi.stubGlobal("fetch", fetchMock);

    // Prime the cache (in production this runs lazily; here we await to test resolve()).
    await fetchOpenRouterEndpoints("moonshotai/kimi-k2.6");

    const model = resolveProviderOverrideModel(
      "openrouter",
      "moonshotai/kimi-k2.6",
      ["moonshotai/int4"],
    );
    expect(model).toBeDefined();
    expect(model!.cost.input).toBeCloseTo(0.95, 5);
    expect(model!.cost.output).toBeCloseTo(4, 5);
    expect(model!.cost.cacheRead).toBeCloseTo(0.16, 5);
    expect(model!.compat).toMatchObject({
      openRouterRouting: { only: ["moonshotai/int4"] },
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: "openrouter",
    });
  });

  it("preserves thinkingLevelMap and compat from the catalog across cold and warm endpoint cache", async () => {
    const endpointsPayload = {
      data: {
        id: "google/gemini-3.1-pro-preview",
        architecture: { input_modalities: ["text", "image"] },
        endpoints: [
          {
            tag: "google-vertex",
            provider_name: "Google",
            context_length: 1048576,
            max_completion_tokens: 65536,
            supported_parameters: ["include_reasoning", "tools"],
            status: 0,
            pricing: { prompt: "0.000002", completion: "0.000012" },
          },
        ],
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, statusText: "OK", json: async () => endpointsPayload })),
    );

    // Cold cache with providerRouting: must merge routing into known compat, not overwrite it.
    const cold = resolveProviderOverrideModel("openrouter", "google/gemini-3.1-pro-preview", ["google-vertex"]);
    expect(cold).toBeDefined();
    expect(cold!.thinkingLevelMap?.minimal).toBeNull();
    expect(clampThinkingLevel(cold!, "minimal")).toBe("low");
    expect(cold!.compat).toMatchObject({
      thinkingFormat: "openrouter",
      supportsStrictMode: true,
      openRouterRouting: { only: ["google-vertex"] },
    });

    // Warm cache: endpoint pricing/limits apply while thinkingLevelMap and compat stay intact.
    await fetchOpenRouterEndpoints("google/gemini-3.1-pro-preview");

    const warmUnpinned = resolveProviderOverrideModel("openrouter", "google/gemini-3.1-pro-preview");
    expect(warmUnpinned).toBeDefined();
    expect(warmUnpinned!.thinkingLevelMap?.minimal).toBeNull();
    expect(clampThinkingLevel(warmUnpinned!, "minimal")).toBe("low");
    expect(clampThinkingLevel(warmUnpinned!, "off")).toBe("low");
    expect(warmUnpinned!.compat).toMatchObject({
      thinkingFormat: "openrouter",
      supportsStrictMode: true,
    });

    const warmPinned = resolveProviderOverrideModel("openrouter", "google/gemini-3.1-pro-preview", ["google-vertex"]);
    expect(warmPinned!.compat).toMatchObject({
      thinkingFormat: "openrouter",
      supportsStrictMode: true,
      openRouterRouting: { only: ["google-vertex"] },
    });
  });

  it("sets openRouterRouting.order for multi-slug routing and caps limits across all pinned endpoints", async () => {
    const endpointsPayload = {
      data: {
        id: "google/gemini-4-neon",
        architecture: { input_modalities: ["text", "image"] },
        endpoints: [
          {
            tag: "google-vertex/global",
            provider_name: "Google",
            context_length: 1048576,
            max_completion_tokens: 943718,
            supported_parameters: ["include_reasoning", "tools"],
            status: 0,
            pricing: { prompt: "0.000003", completion: "0.000015" },
          },
          {
            tag: "google-ai-studio",
            provider_name: "Google AI Studio",
            context_length: 1048576,
            max_completion_tokens: 65536,
            supported_parameters: ["include_reasoning", "tools"],
            status: 0,
            pricing: { prompt: "0.000003", completion: "0.000015" },
          },
          {
            tag: "google-ai-studio/priority",
            provider_name: "Google AI Studio",
            context_length: 1048576,
            max_completion_tokens: 943718,
            supported_parameters: ["include_reasoning", "tools"],
            status: 0,
            pricing: { prompt: "0.0000054", completion: "0.000027" },
          },
        ],
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, statusText: "OK", json: async () => endpointsPayload })),
    );
    await fetchOpenRouterEndpoints("google/gemini-4-neon");

    const model = resolveProviderOverrideModel("openrouter", "google/gemini-4-neon", [
      "google-ai-studio",
      "google-vertex/global",
    ]);
    expect(model).toBeDefined();
    expect(model!.compat).toMatchObject({
      openRouterRouting: {
        only: ["google-ai-studio", "google-vertex/global"],
        order: ["google-ai-studio", "google-vertex/global"],
      },
    });
    expect(model!.maxTokens).toBe(65536);

    // Even when the first pinned endpoint advertises a higher cap than the fallback,
    // limits must fit every endpoint in the pinned pool so fallback cannot 400.
    const reversed = resolveProviderOverrideModel("openrouter", "google/gemini-4-neon", [
      "google-vertex/global",
      "google-ai-studio",
    ]);
    expect(reversed!.maxTokens).toBe(65536);
  });

  it("preserves anthropic-messages api/compat when unpinned and switches to openai-completions when providerRouting is pinned", async () => {
    const endpointsPayload = {
      data: {
        id: "anthropic/claude-sonnet-4.6",
        architecture: { input_modalities: ["text", "image"] },
        endpoints: [
          {
            tag: "anthropic",
            provider_name: "Anthropic",
            context_length: 200000,
            max_completion_tokens: 128000,
            supported_parameters: ["include_reasoning", "tools"],
            status: 0,
            pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003" },
          },
        ],
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, statusText: "OK", json: async () => endpointsPayload })),
    );
    await fetchOpenRouterEndpoints("anthropic/claude-sonnet-4.6");

    const unpinned = resolveProviderOverrideModel("openrouter", "anthropic/claude-sonnet-4.6");
    expect(unpinned).toBeDefined();
    expect(unpinned!.api).toBe("anthropic-messages");
    expect(unpinned!.thinkingLevelMap?.minimal).toBeNull();
    expect(unpinned!.compat).toMatchObject({ forceAdaptiveThinking: true });
    expect(unpinned!.cost.input).toBeCloseTo(3, 5);

    const pinned = resolveProviderOverrideModel("openrouter", "anthropic/claude-sonnet-4.6", ["anthropic"]);
    expect(pinned).toBeDefined();
    expect(pinned!.api).toBe("openai-completions");
    expect(pinned!.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(pinned!.thinkingLevelMap?.minimal).toBeNull();
    expect(pinned!.compat).toEqual({ openRouterRouting: { only: ["anthropic"] } });
  });

  it("falls back to default active endpoint when no providerRouting is specified", async () => {
    const endpointsPayload = {
      data: {
        id: "some-vendor/test-model",
        architecture: { input_modalities: ["text"] },
        endpoints: [
          {
            tag: "zero-cost-provider",
            provider_name: "Zero",
            context_length: 128000,
            max_completion_tokens: 4096,
            supported_parameters: [],
            status: -2,
            pricing: { prompt: "0", completion: "0" },
          },
          {
            tag: "real-provider",
            provider_name: "Real",
            context_length: 128000,
            max_completion_tokens: 4096,
            supported_parameters: [],
            status: 0,
            pricing: { prompt: "0.000002", completion: "0.000008" },
          },
          {
            tag: "smaller-provider",
            provider_name: "Smaller",
            context_length: 64000,
            max_completion_tokens: 2048,
            supported_parameters: [],
            status: 0,
            pricing: { prompt: "0.000001", completion: "0.000004" },
          },
        ],
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, statusText: "OK", json: async () => endpointsPayload })),
    );

    await fetchOpenRouterEndpoints("some-vendor/test-model");
    const model = resolveProviderOverrideModel("openrouter", "some-vendor/test-model");
    expect(model).toBeDefined();
    // Should skip the status=-2 endpoint and pick the active one.
    expect(model!.cost.input).toBeCloseTo(2, 5);
    expect(model!.cost.output).toBeCloseTo(8, 5);
    // Unpinned routing may land on any active endpoint, so limits must fit all of them
    // (an oversized max_tokens makes OpenRouter skip or 400 on smaller endpoints).
    expect(model!.maxTokens).toBe(2048);
    expect(model!.contextWindow).toBe(64000);
    expect(model!.compat).toBeUndefined();
  });

  it("refreshes cached endpoints after TTL (stale-while-revalidate), rejects malformed 200s, and backs off on failure", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-20T00:00:00Z"));

    const makePayload = (promptPrice: string, maxTokens: number) => ({
      data: {
        id: "some-vendor/ttl-test-model",
        architecture: { input_modalities: ["text"] },
        endpoints: [
          {
            tag: "provider-a",
            provider_name: "Provider A",
            context_length: 128000,
            max_completion_tokens: maxTokens,
            supported_parameters: ["include_reasoning"],
            status: 0,
            pricing: { prompt: promptPrice, completion: "0.00001" },
          },
        ],
      },
    });

    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => makePayload("0.000001", 32768),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: "Service Unavailable",
      })
      .mockResolvedValueOnce({
        // Malformed HTTP 200 payload must NOT poison the working cached entry.
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ data: { id: "some-vendor/ttl-test-model" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => makePayload("0.000003", 65536),
      });
    vi.stubGlobal("fetch", fetchMock);

    // Initial fetch populates cache.
    await fetchOpenRouterEndpoints("some-vendor/ttl-test-model");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resolveProviderOverrideModel("openrouter", "some-vendor/ttl-test-model")!.cost.input).toBeCloseTo(1, 5);

    // Within TTL: no refetch.
    vi.advanceTimersByTime(REMOTE_CATALOG_REFRESH_INTERVAL_MS - 1);
    await fetchOpenRouterEndpoints("some-vendor/ttl-test-model");
    expect(resolveProviderOverrideModel("openrouter", "some-vendor/ttl-test-model")!.cost.input).toBeCloseTo(1, 5);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Past TTL: resolver itself starts the background refresh immediately while returning stale data.
    vi.advanceTimersByTime(1);
    const stale = resolveProviderOverrideModel("openrouter", "some-vendor/ttl-test-model");
    expect(stale!.cost.input).toBeCloseTo(1, 5);
    expect(stale!.maxTokens).toBe(32768);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Joining the in-flight refresh settles the 503 without issuing another request.
    await fetchOpenRouterEndpoints("some-vendor/ttl-test-model");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Still inside 60s failure backoff (59,999ms): must NOT refetch; stale data remains usable.
    vi.advanceTimersByTime(59_999);
    const stillStale = resolveProviderOverrideModel("openrouter", "some-vendor/ttl-test-model");
    expect(stillStale!.cost.input).toBeCloseTo(1, 5);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // At 60,000ms: resolver triggers retry; malformed HTTP 200 must preserve stale data and re-enter backoff.
    vi.advanceTimersByTime(1);
    resolveProviderOverrideModel("openrouter", "some-vendor/ttl-test-model");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await fetchOpenRouterEndpoints("some-vendor/ttl-test-model");
    expect(fetchMock).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(59_999);
    const afterMalformed = resolveProviderOverrideModel("openrouter", "some-vendor/ttl-test-model");
    expect(afterMalformed!.cost.input).toBeCloseTo(1, 5);
    expect(afterMalformed!.maxTokens).toBe(32768);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // After backoff expires again, resolver refreshes with the valid new payload.
    vi.advanceTimersByTime(1);
    resolveProviderOverrideModel("openrouter", "some-vendor/ttl-test-model");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await fetchOpenRouterEndpoints("some-vendor/ttl-test-model");
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const refreshed = resolveProviderOverrideModel("openrouter", "some-vendor/ttl-test-model");
    expect(refreshed!.cost.input).toBeCloseTo(3, 5);
    expect(refreshed!.maxTokens).toBe(65536);
  });

  it("backs off failed cold lookups and expires failure-only entries after the retry window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-20T00:00:00Z"));

    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      statusText: "Not Found",
    });
    vi.stubGlobal("fetch", fetchMock);

    // First cold miss starts fetch and returns zero-cost fallback.
    const first = resolveProviderOverrideModel("openrouter", "typo-vendor/nonexistent-model");
    expect(first!.cost.input).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await fetchOpenRouterEndpoints("typo-vendor/nonexistent-model");

    // Within 60s backoff: does not refetch.
    vi.advanceTimersByTime(59_999);
    resolveProviderOverrideModel("openrouter", "typo-vendor/nonexistent-model");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Once backoff expires, failure entry is dropped and a later attempt can retry.
    vi.advanceTimersByTime(1);
    resolveProviderOverrideModel("openrouter", "typo-vendor/nonexistent-model");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await fetchOpenRouterEndpoints("typo-vendor/nonexistent-model");
  });
});

describe("resolveCostPolicyConfig", () => {
  it("returns null when costPolicy is undefined or has no explicit budget", () => {
    expect(resolveCostPolicyConfig(undefined)).toBeNull();
    expect(resolveCostPolicyConfig({})).toBeNull();
    expect(resolveCostPolicyConfig({ freeTierWindowHours: 24 })).toBeNull();
  });

  it("resolves when freeTierBudgetUsd is explicitly set", () => {
    expect(resolveCostPolicyConfig({ freeTierBudgetUsd: 3 })).toEqual({
      freeTierBudgetUsd: 3,
      freeTierWindowHours: 72,
    });
    expect(resolveCostPolicyConfig({ freeTierBudgetUsd: 5, freeTierWindowHours: 24 })).toEqual({
      freeTierBudgetUsd: 5,
      freeTierWindowHours: 24,
    });
  });
});

describe("LLM call types", () => {
  it("defines all canonical call types with a working type guard", () => {
    for (const value of Object.values(LLM_CALL_TYPE)) {
      expect(isLlmCallType(value)).toBe(true);
    }
    expect(isLlmCallType("nonexistent")).toBe(false);
    expect(LLM_CALL_TYPE.GENERATE_IMAGE).toBe("generate_image");
  });
});

describe("UserCostLedger", () => {
  it("stores rows in per-day files and queries rolling-window cost across dates", async () => {
    const muaddibHome = makeTempHome();
    const ledger = new UserCostLedger(muaddibHome);
    const userArc = buildArc("libera", "alice");
    const now = new Date("2026-03-30T15:00:00Z");

    try {
      await ledger.logUserCost(userArc, {
        ts: "2026-03-27T14:59:59Z",
        cost: 0.4,
        byok: false,
        arc: buildArc("libera", "#test"),
        model: "openai:gpt-4o-mini",
      });
      await ledger.logUserCost(userArc, {
        ts: "2026-03-27T15:00:00Z",
        cost: 0.6,
        byok: false,
        arc: buildArc("libera", "#test"),
        model: "openai:gpt-4o-mini",
      });
      await ledger.logUserCost(userArc, {
        ts: "2026-03-29T10:00:00Z",
        cost: 1.2,
        byok: true,
        arc: buildArc("libera", "#ops"),
        model: "openrouter:openai/gpt-4o-mini",
      });

      expect(readFileSync(join(muaddibHome, "users", userArc, "cost", "2026-03-27.jsonl"), "utf-8")).toContain(
        '"cost":0.6',
      );
      expect(readFileSync(join(muaddibHome, "users", userArc, "cost", "2026-03-29.jsonl"), "utf-8")).toContain(
        '"byok":true',
      );

      await expect(ledger.getUserCostInWindow(userArc, 72, { now })).resolves.toBeCloseTo(1.8);
      await expect(ledger.getUserCostInWindow(userArc, 72, { now, byok: false })).resolves.toBeCloseTo(0.6);
      await expect(ledger.getUserCostInWindow(userArc, 72, { now, byok: true })).resolves.toBeCloseTo(1.2);
    } finally {
      rmSync(muaddibHome, { recursive: true, force: true });
    }
  });
});

describe("shouldEmitQuotaWarning", () => {
  it("does not fire below 90% usage", () => {
    const home = makeTempHome();
    try {
      expect(shouldEmitQuotaWarning(home, "libera#alice", 0.89, 72)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("fires at 90%+ and persists cooldown timestamp", () => {
    const home = makeTempHome();
    try {
      const now = new Date("2026-03-30T12:00:00Z");
      expect(shouldEmitQuotaWarning(home, "libera#alice", 0.92, 72, now)).toBe(true);

      const ts = readQuotaWarningTs(join(home, "users", "libera#alice", "quota-warning.json"));
      expect(ts).toBe(now.getTime());
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("respects cooldown period (5% of window)", () => {
    const home = makeTempHome();
    try {
      const t0 = new Date("2026-03-30T12:00:00Z");
      expect(shouldEmitQuotaWarning(home, "libera#alice", 0.95, 72, t0)).toBe(true);

      // 1h later — within 3.6h cooldown
      const t1 = new Date("2026-03-30T13:00:00Z");
      expect(shouldEmitQuotaWarning(home, "libera#alice", 0.96, 72, t1)).toBe(false);

      // 4h later — past 3.6h cooldown
      const t2 = new Date("2026-03-30T16:00:00Z");
      expect(shouldEmitQuotaWarning(home, "libera#alice", 0.97, 72, t2)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("UserKeyStore", () => {
  it("keeps a Discord/Slack user's dir legible and follows it through display-name changes", () => {
    const muaddibHome = makeTempHome();
    try {
      const before = { serverTag: "discord:_DM", nick: "Old Name", userId: "123" };
      expect(buildUserArc(before)).toBe("discord:_DM#Old_Name_123");
      const keyStore = new UserKeyStore(muaddibHome);
      keyStore.setOpenRouterKey(buildUserArc(before), "sk-or-saved");

      const after = { ...before, nick: "New" };
      adoptRenamedUserArc(muaddibHome, after);
      expect(keyStore.getOpenRouterKey(buildUserArc(after))).toBe("sk-or-saved");

      // Someone else taking the old name gets a dir of their own, not the key.
      const impostor = { ...before, userId: "999" };
      adoptRenamedUserArc(muaddibHome, impostor);
      expect(keyStore.getOpenRouterKey(buildUserArc(impostor))).toBeNull();
    } finally {
      rmSync(muaddibHome, { recursive: true, force: true });
    }
  });

  it("throws on corrupt auth.json", () => {
    const muaddibHome = makeTempHome();
    const userArc = buildArc("libera", "alice");
    const keyStore = new UserKeyStore(muaddibHome);

    try {
      const authDir = join(muaddibHome, "users", userArc);
      mkdirSync(authDir, { recursive: true });
      writeFileSync(join(authDir, "auth.json"), '{"openrouter": {"type": "api_key", "key": "x"}');

      expect(() => keyStore.getOpenRouterKey(userArc)).toThrow(/Failed to load/);
    } finally {
      rmSync(muaddibHome, { recursive: true, force: true });
    }
  });
});

describe("AuthStore.withOpenRouterOverride", () => {
  function makeBase(): AuthStore {
    return AuthStore.inMemory({
      anthropic: { type: "api_key", key: "ant-key", env: { ANTHROPIC_REGION: "eu" } },
    });
  }

  it("overrides openrouter and delegates other providers to the base store", async () => {
    const base = makeBase();
    const override = base.withOpenRouterOverride("or-key");

    expect(await override.credentials.read("openrouter")).toEqual({ type: "api_key", key: "or-key" });
    expect(await override.getApiKey("openrouter")).toBe("or-key");
    expect(await override.credentials.list()).toEqual(
      expect.arrayContaining([
        { providerId: "openrouter", type: "api_key" },
        { providerId: "anthropic", type: "api_key" },
      ]),
    );

    // Non-openrouter providers delegate unchanged to the wrapped store.
    expect(await override.credentials.read("anthropic")).toEqual(await base.credentials.read("anthropic"));
    expect(await override.getApiKey("anthropic")).toBe("ant-key");
  });

  it("writes to non-overridden providers reach the base store", async () => {
    const base = makeBase();
    const override = base.withOpenRouterOverride("or-key");

    await override.credentials.modify("jina", async () => ({ type: "api_key", key: "jina-key" }));
    expect(await base.credentials.read("jina")).toEqual({ type: "api_key", key: "jina-key" });

    // The overridden provider is session-scoped: writes stay off the base.
    await override.credentials.modify("openrouter", async () => ({ type: "api_key", key: "rotated" }));
    expect(await override.getApiKey("openrouter")).toBe("rotated");
    expect(await base.credentials.read("openrouter")).toBeUndefined();
  });
});

describe("UserPolicyStore", () => {
  it("returns false for exempt when no policy.json exists", () => {
    const home = makeTempHome();
    try {
      const store = new UserPolicyStore(home);
      expect(store.isExempt("libera#alice")).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reads exempt from policy.json", () => {
    const home = makeTempHome();
    const userArc = "libera#alice";
    try {
      const dir = join(home, "users", userArc);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "policy.json"), JSON.stringify({ exempt: true }));
      const store = new UserPolicyStore(home);
      expect(store.isExempt(userArc)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reads budget overrides from policy.json", () => {
    const home = makeTempHome();
    const userArc = "libera#alice";
    try {
      const dir = join(home, "users", userArc);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "policy.json"), JSON.stringify({ freeTierBudgetUsd: 10, freeTierWindowHours: 48 }));
      const store = new UserPolicyStore(home);
      expect(store.getBudgetOverride(userArc)).toEqual({ freeTierBudgetUsd: 10, freeTierWindowHours: 48 });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("returns null for budget override on empty object", () => {
    const home = makeTempHome();
    const userArc = "libera#alice";
    try {
      const dir = join(home, "users", userArc);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "policy.json"), "{}");
      const store = new UserPolicyStore(home);
      expect(store.getBudgetOverride(userArc)).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("throws on invalid freeTierBudgetUsd", () => {
    const home = makeTempHome();
    const userArc = "libera#alice";
    try {
      const dir = join(home, "users", userArc);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "policy.json"), JSON.stringify({ freeTierBudgetUsd: -1 }));
      const store = new UserPolicyStore(home);
      expect(() => store.getBudgetOverride(userArc)).toThrow(/freeTierBudgetUsd/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("throws on non-boolean exempt", () => {
    const home = makeTempHome();
    const userArc = "libera#alice";
    try {
      const dir = join(home, "users", userArc);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "policy.json"), JSON.stringify({ exempt: "yes" }));
      const store = new UserPolicyStore(home);
      expect(() => store.isExempt(userArc)).toThrow(/exempt must be a boolean/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  describe("triggerModels CRUD", () => {
    it("returns null when no trigger model is set", () => {
      const home = makeTempHome();
      try {
        const store = new UserPolicyStore(home);
        expect(store.getTriggerModel("libera#alice", "!s")).toBeNull();
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("sets and retrieves a trigger model", () => {
      const home = makeTempHome();
      const userArc = "libera#alice";
      try {
        const store = new UserPolicyStore(home);
        store.setTriggerModel(userArc, "!s", {
          model: "openrouter:x-ai/grok-4",
          systemDefaultAtSet: "openrouter:xiaomi/mimo-v2-omni",
          setAt: "2026-04-16T12:00:00Z",
        });
        const entry = store.getTriggerModel(userArc, "!s");
        expect(entry).toEqual({
          model: "openrouter:x-ai/grok-4",
          systemDefaultAtSet: "openrouter:xiaomi/mimo-v2-omni",
          setAt: "2026-04-16T12:00:00Z",
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("preserves operator-managed fields on write", () => {
      const home = makeTempHome();
      const userArc = "libera#alice";
      try {
        const dir = join(home, "users", userArc);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "policy.json"), JSON.stringify({ exempt: true, freeTierBudgetUsd: 5 }));

        const store = new UserPolicyStore(home);
        store.setTriggerModel(userArc, "!s", {
          model: "openrouter:x-ai/grok-4",
          systemDefaultAtSet: "openrouter:xiaomi/mimo-v2-omni",
          setAt: "2026-04-16T12:00:00Z",
        });

        const raw = JSON.parse(readFileSync(join(dir, "policy.json"), "utf-8"));
        expect(raw.exempt).toBe(true);
        expect(raw.freeTierBudgetUsd).toBe(5);
        expect(raw.triggerModels["!s"].model).toBe("openrouter:x-ai/grok-4");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("clears a single trigger model", () => {
      const home = makeTempHome();
      const userArc = "libera#alice";
      try {
        const store = new UserPolicyStore(home);
        store.setTriggerModel(userArc, "!s", {
          model: "openrouter:x-ai/grok-4",
          systemDefaultAtSet: "op-default",
          setAt: "2026-04-16T12:00:00Z",
        });
        store.setTriggerModel(userArc, "!a", {
          model: "openrouter:anthropic/claude-sonnet-4.5",
          systemDefaultAtSet: "op-default-a",
          setAt: "2026-04-16T12:00:00Z",
        });
        const existed = store.clearTriggerModel(userArc, "!s");
        expect(existed).toBe(true);
        expect(store.getTriggerModel(userArc, "!s")).toBeNull();
        expect(store.getTriggerModel(userArc, "!a")).not.toBeNull();
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("returns false when clearing nonexistent trigger model", () => {
      const home = makeTempHome();
      try {
        const store = new UserPolicyStore(home);
        expect(store.clearTriggerModel("libera#alice", "!s")).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("clears all trigger models", () => {
      const home = makeTempHome();
      const userArc = "libera#alice";
      try {
        const store = new UserPolicyStore(home);
        store.setTriggerModel(userArc, "!s", {
          model: "m1", systemDefaultAtSet: "d1", setAt: "2026-01-01T00:00:00Z",
        });
        store.setTriggerModel(userArc, "!a", {
          model: "m2", systemDefaultAtSet: "d2", setAt: "2026-01-01T00:00:00Z",
        });
        const count = store.clearAllTriggerModels(userArc);
        expect(count).toBe(2);
        expect(store.listTriggerModels(userArc)).toEqual({});
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("removes triggerModels key from JSON when all entries cleared", () => {
      const home = makeTempHome();
      const userArc = "libera#alice";
      try {
        const store = new UserPolicyStore(home);
        store.setTriggerModel(userArc, "!s", {
          model: "m1", systemDefaultAtSet: "d1", setAt: "2026-01-01T00:00:00Z",
        });
        store.clearTriggerModel(userArc, "!s");
        const dir = join(home, "users", userArc);
        const raw = JSON.parse(readFileSync(join(dir, "policy.json"), "utf-8"));
        expect(raw.triggerModels).toBeUndefined();
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("markSystemDefaultNotified updates systemDefaultAtSet", () => {
      const home = makeTempHome();
      const userArc = "libera#alice";
      try {
        const store = new UserPolicyStore(home);
        store.setTriggerModel(userArc, "!s", {
          model: "openrouter:x-ai/grok-4",
          systemDefaultAtSet: "old-default",
          setAt: "2026-04-16T12:00:00Z",
        });
        store.markSystemDefaultNotified(userArc, "!s", "new-default");
        const entry = store.getTriggerModel(userArc, "!s");
        expect(entry!.systemDefaultAtSet).toBe("new-default");
        expect(entry!.model).toBe("openrouter:x-ai/grok-4");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("validates triggerModels entries on load", () => {
      const home = makeTempHome();
      const userArc = "libera#alice";
      try {
        const dir = join(home, "users", userArc);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "policy.json"), JSON.stringify({
          triggerModels: { "!s": { model: 42 } },
        }));
        const store = new UserPolicyStore(home);
        expect(() => store.listTriggerModels(userArc)).toThrow(/triggerModels\['!s'\]/);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("rejects trigger keys not starting with !", () => {
      const home = makeTempHome();
      const userArc = "libera#alice";
      try {
        const dir = join(home, "users", userArc);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "policy.json"), JSON.stringify({
          triggerModels: { "bad": { model: "m", systemDefaultAtSet: "d", setAt: "t" } },
        }));
        const store = new UserPolicyStore(home);
        expect(() => store.listTriggerModels(userArc)).toThrow(/must start with '!'/);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  });
});

describe("checkUserBudget", () => {
  it("returns byok and exempt states before validating free-tier policy", async () => {
    const muaddibHome = makeTempHome();
    const userArc = buildArc("libera", "alice");
    const keyStore = new UserKeyStore(muaddibHome);
    const policyStore = new UserPolicyStore(muaddibHome);
    const ledger = new UserCostLedger(muaddibHome);

    try {
      keyStore.setOpenRouterKey(userArc, "sk-or-v1-user");
      await expect(checkUserBudget({
        costPolicy: { freeTierBudgetUsd: -1 },
        userArc,
        keyStore,
        policyStore,
        ledger,
      })).resolves.toMatchObject({
        allowed: true,
        state: "byok",
        openRouterKey: "sk-or-v1-user",
      });

      keyStore.clearOpenRouterKey(userArc);
      const policyDir = join(muaddibHome, "users", userArc);
      mkdirSync(policyDir, { recursive: true });
      writeFileSync(join(policyDir, "policy.json"), JSON.stringify({ exempt: true }));
      await expect(checkUserBudget({
        costPolicy: { freeTierWindowHours: 0 },
        userArc,
        keyStore,
        policyStore,
        ledger,
      })).resolves.toMatchObject({
        allowed: true,
        state: "exempt",
      });
    } finally {
      rmSync(muaddibHome, { recursive: true, force: true });
    }
  });

  it("uses per-user policy.json overrides over global costPolicy", async () => {
    const muaddibHome = makeTempHome();
    const userArc = buildArc("libera", "alice");
    const keyStore = new UserKeyStore(muaddibHome);
    const policyStore = new UserPolicyStore(muaddibHome);
    const ledger = new UserCostLedger(muaddibHome);
    const now = new Date("2026-03-30T15:00:00Z");

    try {
      // Log $1.50 of spending
      await ledger.logUserCost(userArc, {
        ts: "2026-03-30T10:00:00Z",
        cost: 1.5,
        byok: false,
        arc: buildArc("libera", "#test"),
        model: "openai:gpt-4o-mini",
      });

      // Global policy: $1.00 budget → over budget
      const overBudget = await checkUserBudget({
        costPolicy: { freeTierBudgetUsd: 1.0, freeTierWindowHours: 72 },
        userArc,
        keyStore,
        policyStore,
        ledger,
        now,
      });
      expect(overBudget.state).toBe("over_budget");
      expect(overBudget.allowed).toBe(false);

      // Write per-user policy with higher budget → allowed
      const policyDir = join(muaddibHome, "users", userArc);
      mkdirSync(policyDir, { recursive: true });
      writeFileSync(
        join(policyDir, "policy.json"),
        JSON.stringify({ freeTierBudgetUsd: 5.0 }),
      );

      const allowed = await checkUserBudget({
        costPolicy: { freeTierBudgetUsd: 1.0, freeTierWindowHours: 72 },
        userArc,
        keyStore,
        policyStore,
        ledger,
        now,
      });
      expect(allowed.state).toBe("free");
      expect(allowed.allowed).toBe(true);
      expect(allowed.budget).toBe(5.0);
      expect(allowed.windowHours).toBe(72);
    } finally {
      rmSync(muaddibHome, { recursive: true, force: true });
    }
  });

  it("per-user policy.json can override windowHours independently", async () => {
    const muaddibHome = makeTempHome();
    const userArc = buildArc("libera", "bob");
    const keyStore = new UserKeyStore(muaddibHome);
    const policyStore = new UserPolicyStore(muaddibHome);
    const ledger = new UserCostLedger(muaddibHome);
    const now = new Date("2026-03-30T15:00:00Z");

    try {
      // Log $0.50 spending 25h ago
      await ledger.logUserCost(userArc, {
        ts: "2026-03-29T14:00:00Z",
        cost: 0.5,
        byok: false,
        arc: buildArc("libera", "#test"),
        model: "openai:gpt-4o-mini",
      });

      // Global: 72h window → spending visible, over budget
      const global72h = await checkUserBudget({
        costPolicy: { freeTierBudgetUsd: 0.4, freeTierWindowHours: 72 },
        userArc,
        keyStore,
        policyStore,
        ledger,
        now,
      });
      expect(global72h.state).toBe("over_budget");

      // Per-user override: 24h window → spending outside window
      const policyDir = join(muaddibHome, "users", userArc);
      mkdirSync(policyDir, { recursive: true });
      writeFileSync(
        join(policyDir, "policy.json"),
        JSON.stringify({ freeTierWindowHours: 24 }),
      );

      const narrow = await checkUserBudget({
        costPolicy: { freeTierBudgetUsd: 0.4, freeTierWindowHours: 72 },
        userArc,
        keyStore,
        policyStore,
        ledger,
        now,
      });
      expect(narrow.state).toBe("free");
      expect(narrow.windowHours).toBe(24);
    } finally {
      rmSync(muaddibHome, { recursive: true, force: true });
    }
  });
});

describe("applyUserPolicyOverride", () => {
  it("returns global when override is null", () => {
    const global = { freeTierBudgetUsd: 2, freeTierWindowHours: 72 };
    expect(applyUserPolicyOverride(global, null)).toBe(global);
  });

  it("selectively overrides fields", () => {
    const global = { freeTierBudgetUsd: 2, freeTierWindowHours: 72 };
    expect(applyUserPolicyOverride(global, { freeTierBudgetUsd: 10 })).toEqual({
      freeTierBudgetUsd: 10,
      freeTierWindowHours: 72,
    });
  });
});
