import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isModelType } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PiAiModelAdapter,
  PiAiModelResolutionError,
} from "../src/models/pi-ai-model-adapter.js";
import { RemoteModelCatalog } from "../src/models/remote-catalog.js";
import { piAiModels } from "../src/models/pi-ai-models.js";

describe("PiAiModelAdapter", () => {
  const adapter = new PiAiModelAdapter();

  // Central cleanup: an assertion failure mid-test must not leak a fetch stub
  // into later tests.
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("resolves a known provider:model spec via pi-ai registry", async () => {
    const resolved = await adapter.resolve("openai:gpt-4o-mini");

    expect(resolved.spec.provider).toBe("openai");
    expect(resolved.spec.modelId).toBe("gpt-4o-mini");
    expect(resolved.model.provider).toBe("openai");
    expect(resolved.model.id).toBe("gpt-4o-mini");
  });

  it("resolves DeepSeek V4.1 Flash via pi-ai registry", async () => {
    const resolved = await adapter.resolve("deepseek:deepseek-flash");
    const compat = resolved.model.compat as { thinkingFormat?: string } | undefined;

    expect(resolved.spec.provider).toBe("deepseek");
    expect(resolved.model.id).toBe("deepseek-flash");
    expect(resolved.model.provider).toBe("deepseek");
    expect(resolved.model.api).toBe("openai-completions");
    expect(resolved.model.baseUrl).toBe("https://api.deepseek.com");
    expect(compat?.thinkingFormat).toBe("deepseek");
    expect(resolved.model.reasoning).toBe(true);
  });

  it("resolves DeepSeek V4 Pro with current pricing and limits", async () => {
    const resolved = await adapter.resolve("deepseek:deepseek-v4-pro");
    const compat = resolved.model.compat as { thinkingFormat?: string } | undefined;

    expect(resolved.spec.provider).toBe("deepseek");
    expect(resolved.model.id).toBe("deepseek-v4-pro");
    expect(resolved.model.provider).toBe("deepseek");
    expect(resolved.model.api).toBe("openai-completions");
    expect(resolved.model.baseUrl).toBe("https://api.deepseek.com");
    expect(compat?.thinkingFormat).toBe("deepseek");
    expect(resolved.model.reasoning).toBe(true);
    expect(resolved.model.cost.input).toBe(1.32);
    expect(resolved.model.cost.output).toBe(3.96);
    expect(resolved.model.cost.cacheRead).toBe(0.044);
    expect(resolved.model.contextWindow).toBe(1_000_000);
    expect(resolved.model.maxTokens).toBe(384_000);
  });

  it("throws explicit error for unknown provider", async () => {
    await expect(adapter.resolve("nonexistent-provider:model")).rejects.toThrow(PiAiModelResolutionError);
    await expect(adapter.resolve("nonexistent-provider:model")).rejects.toThrow("Unknown provider");
  });

  it("throws explicit error for unknown model under a known provider", async () => {
    // The catalog is consulted on a miss; an empty response keeps it a miss.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ models: [] }), { status: 200 })));

    await expect(adapter.resolve("openai:not-a-real-model")).rejects.toThrow(PiAiModelResolutionError);
    await expect(adapter.resolve("openai:not-a-real-model")).rejects.toThrow("Unknown model");
  });

  it("resolves a model missing from the static registry via an on-miss catalog fetch", async () => {
    // The @provider:model override lets a user name a model released after
    // this process started, so a miss must refetch that provider's catalog.
    const model = {
      id: "claude-opus-99",
      name: "Claude Opus 99",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      reasoning: true,
      input: ["text"],
      cost: { input: 30, output: 150, cacheRead: 3, cacheWrite: 37.5 },
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ models: [model] }), {
          status: 200,
          headers: { "last-modified": new Date(Date.now() + 86_400_000).toUTCString() },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const resolved = await adapter.resolve("anthropic:claude-opus-99");

    expect(String(fetchMock.mock.calls[0])).toContain("/api/models/providers/anthropic");
    expect(resolved.model.cost.input).toBe(30);
    expect(resolved.model.contextWindow).toBe(1_000_000);

    // Served from the overlay afterwards, without refetching.
    const again = await adapter.resolve("anthropic:claude-opus-99");
    expect(again.model.id).toBe("claude-opus-99");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a catalog outage instead of claiming the model does not exist", async () => {
    // Own provider (mistral) so the 60s miss throttle stays test-order independent.
    const fetchMock = vi.fn(async () => {
      throw new Error("network down");
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(adapter.resolve("mistral:mistral-not-real")).rejects.toThrow("catalog unavailable");

    // A persistent outage is throttled: the immediate retry must not refetch.
    await expect(adapter.resolve("mistral:mistral-not-real")).rejects.toThrow(PiAiModelResolutionError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("resolves known openrouter model via static registry", async () => {
    const resolved = await adapter.resolve("openrouter:openrouter/auto");

    expect(resolved.spec.provider).toBe("openrouter");
    expect(resolved.model.provider).toBe("openrouter");
    expect(resolved.model.api).toBe("openai-completions");
  });

  it("resolves unknown openrouter model via dynamic fallback (zero-cost if cache not ready)", async () => {
    // In tests the background fetch may not have landed; either way the model must resolve.
    // Note: digit-hyphen-digit normalization converts 3-1 to 3.1 in the fallback ID.
    const resolved = await adapter.resolve("openrouter:google/gemini-3-1-pro-preview");

    expect(resolved.spec.provider).toBe("openrouter");
    expect(resolved.model.provider).toBe("openrouter");
    expect(resolved.model.id).toBe("google/gemini-3.1-pro-preview");
    expect(resolved.model.api).toBe("openai-completions");
    expect(resolved.model.baseUrl).toBe("https://openrouter.ai/api/v1");
  });
});

// Muaddib persists, logs and delivers errorMessage, so it relies on pi-ai keeping
// OpenRouter's native_finish_reason there (we patched it in until pi-ai 1.10.0).
describe("pi-ai: OpenRouter finish-reason diagnostics", () => {
  it.each([
    ["error", "MALFORMED_FUNCTION_CALL", "error", "Provider finish_reason: error (native_finish_reason: MALFORMED_FUNCTION_CALL)"],
    ["content_filter", "SAFETY", "content_filter", "Provider finish_reason: content_filter (native_finish_reason: SAFETY)"],
    // OpenRouter can repeat finish_reason on a trailing usage chunk without native_finish_reason.
    ["error", "MALFORMED_FUNCTION_CALL", undefined, "Provider finish_reason: error (native_finish_reason: MALFORMED_FUNCTION_CALL)"],
    ["error", undefined, "error", "Provider finish_reason: error"],
    ["error", "error", "error", "Provider finish_reason: error"],
    ["error", "", "error", "Provider finish_reason: error"],
    ["stop", "STOP", "stop", undefined],
  ])("preserves diagnostics for %s / %s → %s", async (finishReason, nativeReason, trailingFinishReason, errorMessage) => {
    const model = piAiModels.getModel("openrouter", "openrouter/auto")!;
    const chunk = {
      id: "gen-diagnostic-test",
      choices: [{ index: 0, delta: {}, finish_reason: finishReason, native_finish_reason: nativeReason }],
    };
    const usageChunk = {
      ...chunk,
      choices: [{ index: 0, delta: {}, finish_reason: trailingFinishReason ?? finishReason }],
      usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
    };
    const stream = piAiModels.streamSimple(model, {
      messages: [{ role: "user", content: "Draw a comic", timestamp: 0 }],
    }, {
      apiKey: "test-key",
      fetch: async () => new Response(
        `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(usageChunk)}\n\ndata: [DONE]\n\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    });
    const result = await stream.result();
    expect(result.stopReason).toBe(finishReason === "stop" ? "stop" : "error");
    expect(result.errorMessage).toBe(errorMessage);
    // The terminal event used by the agent carries the same diagnostic as result().
    const events = [];
    for await (const event of stream) events.push(event);
    if (finishReason !== "stop") {
      expect(events.at(-1)).toMatchObject({ type: "error", error: { errorMessage } });
    }
  });
});

describe("RemoteModelCatalog", () => {
  /**
   * A model id pi-ai will never bake into its static catalog, standing in for
   * the real motivating case (`anthropic:claude-opus-5`, published by pi.dev
   * long before the pinned pi-ai release knew about it).
   */
  const NEW_MODEL = {
    id: "claude-muaddib-test-9",
    name: "Claude Muaddib Test 9",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  };

  const tempDirs: string[] = [];
  let cachePath: string;

  beforeEach(async () => {
    const dir = await mkdtemp(join(tmpdir(), "muaddib-catalog-"));
    tempDirs.push(dir);
    cachePath = join(dir, "models-store.json");
  });

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })));
  });

  function catalogResponse(models: unknown[], init: ResponseInit = {}): Response {
    return new Response(JSON.stringify({ models }), {
      status: 200,
      headers: { "last-modified": "Fri, 24 Jul 2026 22:00:00 GMT" },
      ...init,
    });
  }

  function catalog(fetchImpl: unknown, now?: () => number): RemoteModelCatalog {
    return new RemoteModelCatalog({ fetchImpl: fetchImpl as typeof fetch, now, builtinGeneratedAt: 0 });
  }

  it("serves models published after the static pi-ai catalog was baked", async () => {
    const models = builtinModels();
    expect(models.getModel("anthropic", NEW_MODEL.id)).toBeUndefined();

    const fetchImpl = vi.fn(async () => catalogResponse([NEW_MODEL]));
    const remote = catalog(fetchImpl);
    remote.attach(models);

    const result = await remote.refresh(["anthropic"], { cachePath });

    expect(result.fetched).toEqual(["anthropic"]);
    expect(result.aborted).toBe(false);
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL("https://pi.dev/api/models/providers/anthropic?types=chat%2Cimage"),
      expect.anything(),
    );
    const resolved = models.getModel("anthropic", NEW_MODEL.id);
    expect(resolved?.cost.input).toBe(5);
    expect(resolved?.contextWindow).toBe(1_000_000);
    // Typed lookups go through getAllModels() and must agree.
    expect(models.getModelOfType("chat", "anthropic", NEW_MODEL.id)).toBeDefined();
    // Static entries stay resolvable alongside the overlay.
    expect(models.getModel("anthropic", "claude-opus-4-5")).toBeDefined();
  });

  it("serves new image models without listing them as chat models, also from the cache", async () => {
    const image = {
      id: "muaddib-test-image-9", name: "Test Image 9", type: "image", api: "pi-image", provider: "radius",
      baseUrl: "https://radius.pi.dev/v1", input: ["text", "image"], output: ["image"],
      cost: { input: 1, output: 2, imageOutput: 30, cacheRead: 0, cacheWrite: 0 },
    };
    // Same id as both types (as OpenRouter lists Gemini image models): neither may replace the other.
    const chat = { ...NEW_MODEL, id: image.id, provider: "radius" };
    const noPrice = { ...image, id: "muaddib-test-image-unpriced", cost: { imageOutput: 30 } };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await catalog(async () => catalogResponse([image, chat, noPrice, { id: "decider", type: "classifier" }])).refresh(["radius"], { cachePath });

    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain("ignoring 1 incomplete entries (muaddib-test-image-unpriced)");

    const models = builtinModels();
    const restored = catalog(() => { throw new Error("network must not be used"); });
    restored.attach(models);
    await restored.refresh(["radius"], { cachePath, allowNetwork: false });

    expect(models.getModelOfType("image", "radius", image.id)?.cost).toEqual(image.cost);
    expect(models.getModelOfType("image", "radius", noPrice.id)).toBeUndefined();
    expect(models.getModel("radius", image.id)?.api).toBe("anthropic-messages");
    expect(models.getModels("radius").every((model) => isModelType(model, "chat"))).toBe(true);
    expect(models.getModelOfType("image", "radius", "gemini-nano-banana-3")).toBeDefined();
    warn.mockRestore();
  });

  it("accepts a catalog of skipped types only, but keeps the old one when all chat entries are broken", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const image = {
      id: "img", name: "Img", type: "image", api: "pi-image", baseUrl: "https://x", input: ["text"], output: ["image"],
      cost: { input: 1, output: 2, imageOutput: 30, cacheRead: 0, cacheWrite: 0 },
    };
    const responses = [
      [NEW_MODEL],
      [{ id: NEW_MODEL.id }, image],
      [{ id: "decider", type: "classifier" }],
      [NEW_MODEL, { ...image, cost: { ...image.cost, imageOutput: "NaN" } }],
    ];
    const remote = catalog(async () => catalogResponse(responses.shift()!));
    const refresh = async () => (await remote.refresh(["anthropic"], { cachePath, maxAgeMs: 0 })).errors.size;
    const ids = () => remote.getModels("anthropic").map((model) => model.id);

    expect([await refresh(), ids()]).toEqual([0, [NEW_MODEL.id]]);
    expect([await refresh(), ids()]).toEqual([1, [NEW_MODEL.id]]);
    expect([await refresh(), ids()]).toEqual([0, []]);
    expect([await refresh(), ids()]).toEqual([0, [NEW_MODEL.id]]);
    warn.mockRestore();
  });

  it("overrides stale static entries by model id", async () => {
    const models = builtinModels();
    const staticModel = models.getModel("anthropic", "claude-opus-4-5");
    expect(staticModel).toBeDefined();

    const remote = catalog(async () =>
      catalogResponse([{ ...staticModel, cost: { ...staticModel!.cost, input: 42 } }]),
    );
    remote.attach(models);
    await remote.refresh(["anthropic"], { cachePath });

    expect(models.getModel("anthropic", "claude-opus-4-5")?.cost.input).toBe(42);
  });

  it("keeps the static entry when the remote model is incomplete", async () => {
    const models = builtinModels();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Only an id: replacing the static model with this would strip api/baseUrl/cost.
    const remote = catalog(async () => catalogResponse([{ id: "claude-opus-4-5" }, NEW_MODEL]));
    remote.attach(models);
    await remote.refresh(["anthropic"], { cachePath });

    expect(models.getModel("anthropic", "claude-opus-4-5")?.baseUrl).toBe("https://api.anthropic.com");
    expect(models.getModel("anthropic", NEW_MODEL.id)).toBeDefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("persists the catalog and restores it without network access", async () => {
    await catalog(async () => catalogResponse([NEW_MODEL])).refresh(["anthropic"], { cachePath });

    const persisted = JSON.parse(await readFile(cachePath, "utf8")) as Record<string, { models: unknown[] }>;
    expect(persisted.anthropic.models).toHaveLength(1);

    const models = builtinModels();
    const reader = catalog(() => {
      throw new Error("network must not be used");
    });
    reader.attach(models);
    await reader.load(cachePath);

    expect(models.getModel("anthropic", NEW_MODEL.id)).toBeDefined();
  });

  it("skips the network while a cached entry is fresh, and refetches once stale", async () => {
    const fetchImpl = vi.fn(async () => catalogResponse([NEW_MODEL]));
    let now = 1_000_000;
    const clock = () => now;

    await catalog(fetchImpl, clock).refresh(["anthropic"], { cachePath });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now += 3 * 60 * 60 * 1000;
    const fresh = await catalog(fetchImpl, clock).refresh(["anthropic"], { cachePath });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fresh.fetched).toEqual([]);

    now += 2 * 60 * 60 * 1000;
    const stale = await catalog(fetchImpl, clock).refresh(["anthropic"], { cachePath });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(stale.fetched).toEqual(["anthropic"]);
  });

  it("records providers that have no remote catalog instead of refetching them", async () => {
    const fetchImpl = vi.fn(async () => new Response("not found", { status: 404 }));

    const first = await catalog(fetchImpl).refresh(["llama"], { cachePath });
    expect(first.errors.size).toBe(0);
    expect(first.fetched).toEqual([]);

    await catalog(fetchImpl).refresh(["llama"], { cachePath });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reports per-provider failures without dropping healthy providers", async () => {
    const fetchImpl = vi.fn(async (url: URL) =>
      url.pathname.endsWith("anthropic")
        ? catalogResponse([NEW_MODEL])
        : new Response("boom", { status: 500 }),
    );
    const models = builtinModels();
    const remote = catalog(fetchImpl);
    remote.attach(models);

    const result = await remote.refresh(["anthropic", "openai"], { cachePath });

    expect(result.fetched).toEqual(["anthropic"]);
    expect(result.errors.get("openai")?.message).toContain("500");
    expect(models.getModel("anthropic", NEW_MODEL.id)).toBeDefined();
  });

  it("rejects a remote model whose cost rates are incomplete", async () => {
    // pi's calculateCost() multiplies all four rates unguarded: a missing rate
    // makes the total NaN, and NaN quietly defeats every budget comparison.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const models = builtinModels();
    const staticModel = models.getModel("anthropic", "claude-opus-4-5")!;
    const remote = catalog(async () =>
      catalogResponse([
        { ...staticModel, cost: { input: 1, output: 2 } },
        NEW_MODEL,
      ]),
    );
    remote.attach(models);
    await remote.refresh(["anthropic"], { cachePath });

    expect(models.getModel("anthropic", "claude-opus-4-5")?.cost.cacheRead).toBe(staticModel.cost.cacheRead);
    expect(models.getModel("anthropic", NEW_MODEL.id)).toBeDefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("accepts models with an empty baseUrl", async () => {
    // Azure deployments legitimately publish baseUrl: "" and take the real URL
    // from user config; rejecting them would drop that provider's whole catalog.
    const models = builtinModels();
    const remote = catalog(async () => catalogResponse([{ ...NEW_MODEL, baseUrl: "" }]));
    remote.attach(models);
    await remote.refresh(["anthropic"], { cachePath });

    expect(models.getModel("anthropic", NEW_MODEL.id)?.baseUrl).toBe("");
  });

  it("keeps the cached catalog when a 200 response carries no usable entries", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await catalog(async () => catalogResponse([NEW_MODEL])).refresh(["anthropic"], { cachePath });

    const models = builtinModels();
    // An error body served as 200: zero valid entries must not be cached as a
    // successful (and therefore fresh-for-4h) empty catalog.
    const remote = catalog(async () => new Response(JSON.stringify({ error: "temporary failure" }), { status: 200 }));
    remote.attach(models);
    const result = await remote.refresh(["anthropic"], { cachePath, maxAgeMs: 0 });

    expect(result.errors.get("anthropic")?.message).toContain("no usable model entries");
    expect(models.getModel("anthropic", NEW_MODEL.id)).toBeDefined();
    warn.mockRestore();
  });

  it("restores from cache without any network when offline", async () => {
    await catalog(async () => catalogResponse([NEW_MODEL])).refresh(["anthropic"], { cachePath });

    const models = builtinModels();
    const remote = catalog(() => {
      throw new Error("network must not be used");
    });
    remote.attach(models);
    const result = await remote.refresh(["anthropic"], { cachePath, maxAgeMs: 0, allowNetwork: false });

    expect(result.fetched).toEqual([]);
    expect(result.models).toBeGreaterThan(0);
    expect(models.getModel("anthropic", NEW_MODEL.id)).toBeDefined();
  });

  it("keeps the cached catalog when the response payload is unusable", async () => {
    await catalog(async () => catalogResponse([NEW_MODEL])).refresh(["anthropic"], { cachePath });

    const models = builtinModels();
    const remote = catalog(async () => new Response("42", { status: 200 }));
    remote.attach(models);
    const result = await remote.refresh(["anthropic"], { cachePath, maxAgeMs: 0 });

    expect(result.errors.get("anthropic")?.message).toContain("unexpected shape");
    expect(models.getModel("anthropic", NEW_MODEL.id)).toBeDefined();
  });

  it("reports an aborted refresh instead of claiming success", async () => {
    const controller = new AbortController();
    const remote = catalog(async () => {
      controller.abort();
      throw new Error("aborted");
    });

    const result = await remote.refresh(["anthropic"], { cachePath, signal: controller.signal });

    expect(result.aborted).toBe(true);
    expect(result.errors.size).toBe(0);
  });

  it("coalesces concurrent misses for one provider into a single request", async () => {
    let resolveFetch: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      resolveFetch = r;
    });
    const fetchImpl = vi.fn(async () => {
      await gate;
      return catalogResponse([NEW_MODEL]);
    });
    const remote = catalog(fetchImpl);

    const both = Promise.all([
      remote.refresh(["anthropic"], { cachePath, maxAgeMs: 0 }),
      remote.refresh(["anthropic"], { cachePath, maxAgeMs: 0 }),
    ]);
    resolveFetch!();
    await both;

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps serving a refreshed catalog when the cache cannot be written", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const models = builtinModels();
    const remote = catalog(async () => catalogResponse([NEW_MODEL]));
    remote.attach(models);

    // A directory where the cache file should be: writing must fail.
    const result = await remote.refresh(["anthropic"], { cachePath: tmpdir() });

    expect(result.errors.size).toBe(0);
    expect(models.getModel("anthropic", NEW_MODEL.id)).toBeDefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("ignores a catalog that is older than pi-ai's baked-in one", async () => {
    const models = builtinModels();
    // Baked data generated after the remote catalog was last modified.
    const remote = new RemoteModelCatalog({
      fetchImpl: (async () => catalogResponse([NEW_MODEL])) as unknown as typeof fetch,
      builtinGeneratedAt: Date.parse("Sat, 25 Jul 2026 00:00:00 GMT"),
    });
    remote.attach(models);
    await remote.refresh(["anthropic"], { cachePath });

    expect(models.getModel("anthropic", NEW_MODEL.id)).toBeUndefined();
    expect(models.getModel("anthropic", "claude-opus-4-5")).toBeDefined();
  });

  it("starts from scratch when the cache file is corrupt", async () => {
    await writeFile(cachePath, "{not json", "utf8");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const models = builtinModels();
    const remote = catalog(async () => catalogResponse([NEW_MODEL]));
    remote.attach(models);
    await remote.refresh(["anthropic"], { cachePath });

    expect(warn).toHaveBeenCalled();
    expect(models.getModel("anthropic", NEW_MODEL.id)).toBeDefined();
    warn.mockRestore();
  });
});
