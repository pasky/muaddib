import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAssistantMessageEventStream, type AssistantMessageEvent } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NOOP_LOGGER } from "../src/app/logging.js";
import {
  AuthStore,
  loadCredentialsFile,
  saveCredentialsFile,
  SubscriptionAuth,
} from "../src/auth/auth-store.js";
import { streamSimpleWithSubscription } from "../src/auth/subscription-stream.js";
import { withCostSpan } from "../src/cost/cost-span.js";
import { modelCatalog, piAiModels } from "../src/models/pi-ai-models.js";
import { errorStream, makeAssistantMessage, textStream } from "./e2e/helpers.js";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "muaddib-auth-store-"));
}

describe("loadCredentialsFile / saveCredentialsFile", () => {
  it("round-trips credentials and creates parent directories with 0600 mode", () => {
    const dir = makeTempDir();
    try {
      const path = join(dir, "nested", "auth.json");
      saveCredentialsFile(path, { jina: { type: "api_key", key: "jina-key" } });
      expect(loadCredentialsFile(path)).toEqual({ jina: { type: "api_key", key: "jina-key" } });
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns an empty object for missing or empty files", () => {
    const dir = makeTempDir();
    try {
      expect(loadCredentialsFile(join(dir, "absent.json"))).toEqual({});
      const empty = join(dir, "empty.json");
      writeFileSync(empty, "\n");
      expect(loadCredentialsFile(empty)).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws on malformed content instead of silently defaulting", () => {
    const dir = makeTempDir();
    try {
      const corrupt = join(dir, "auth.json");
      writeFileSync(corrupt, '{"openai": {"key": sk-secret}}');
      expect(() => loadCredentialsFile(corrupt)).toThrow(/Failed to parse/);
      // The parse error must not quote the file's credentials.
      expect(() => loadCredentialsFile(corrupt)).not.toThrow(/sk-secret/);
      const array = join(dir, "array.json");
      writeFileSync(array, "[]");
      expect(() => loadCredentialsFile(array)).toThrow(/JSON object/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AuthStore", () => {
  it("file-backed store persists modify/delete across instances", async () => {
    const dir = makeTempDir();
    try {
      const path = join(dir, "auth.json");
      const store = AuthStore.create(path, SubscriptionAuth.none());
      await store.credentials.modify("openrouter", async () => ({ type: "api_key", key: "or-key" }));
      expect(await store.getApiKey("openrouter")).toBe("or-key");

      const reopened = AuthStore.create(path, SubscriptionAuth.none());
      expect(await reopened.credentials.read("openrouter")).toEqual({ type: "api_key", key: "or-key" });
      expect(await reopened.credentials.list()).toEqual([{ providerId: "openrouter", type: "api_key" }]);

      await reopened.credentials.delete("openrouter");
      expect(await store.credentials.read("openrouter")).toBeUndefined();
      expect(readFileSync(path, "utf8")).not.toContain("or-key");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits for another holder of the auth.json lock (e.g. pi refreshing a token) before modifying", async () => {
    const dir = makeTempDir();
    try {
      const path = join(dir, "auth.json");
      saveCredentialsFile(path, { jina: { type: "api_key", key: "jina-key" } });
      const release = await lockfile.lock(path, { stale: 30_000 });
      const store = AuthStore.create(path, SubscriptionAuth.none());
      let modified = false;
      const pending = store.credentials
        .modify("openrouter", async () => ({ type: "api_key", key: "or-key" }))
        .then(() => {
          modified = true;
        });

      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(modified).toBe(false);
      await release();
      await pending;

      expect(loadCredentialsFile(path)).toEqual({
        jina: { type: "api_key", key: "jina-key" },
        openrouter: { type: "api_key", key: "or-key" },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("modify leaves the entry unchanged when fn returns undefined", async () => {
    const store = AuthStore.inMemory({ jina: { type: "api_key", key: "keep-me" } });
    const result = await store.credentials.modify("jina", async () => undefined);
    expect(result).toEqual({ type: "api_key", key: "keep-me" });
    expect(await store.credentials.read("jina")).toEqual({ type: "api_key", key: "keep-me" });
  });

  it("getApiKey resolves stored api_key credentials for non-model providers", async () => {
    const store = AuthStore.inMemory({
      jina: { type: "api_key", key: "jina-key" },
      "slack-T123": { type: "api_key", key: "xoxb-token" },
    });
    expect(await store.getApiKey("jina")).toBe("jina-key");
    expect(await store.getApiKey("slack-T123")).toBe("xoxb-token");
  });

  it("resolves configured key values on read like pi's AuthStorage did", async () => {
    process.env.MUADDIB_TEST_AUTH_KEY = "from-env";
    try {
      const store = AuthStore.inMemory({
        "env-ref": { type: "api_key", key: "$MUADDIB_TEST_AUTH_KEY" },
        "env-braced": { type: "api_key", key: "prefix-${MUADDIB_TEST_AUTH_KEY}" },
        "cred-env": { type: "api_key", key: "$LOCAL_ONLY", env: { LOCAL_ONLY: "from-cred-env" } },
        command: { type: "api_key", key: "!echo cmd-key" },
        escaped: { type: "api_key", key: "lit$$eral" },
        missing: { type: "api_key", key: "$MUADDIB_TEST_AUTH_UNSET" },
      });
      expect(await store.getApiKey("env-ref")).toBe("from-env");
      expect(await store.getApiKey("env-braced")).toBe("prefix-from-env");
      expect(await store.getApiKey("cred-env")).toBe("from-cred-env");
      expect(await store.getApiKey("command")).toBe("cmd-key");
      expect(await store.getApiKey("escaped")).toBe("lit$eral");
      expect(await store.credentials.read("missing")).toEqual({
        type: "api_key",
        key: undefined,
      });
    } finally {
      delete process.env.MUADDIB_TEST_AUTH_KEY;
    }
  });
});

function bridgeModel(id: string, provider = "anthropic") {
  return {
    id,
    name: id,
    api: "anthropic-messages",
    provider,
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  };
}

describe("AuthStore model catalog bridge", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // OpenRouter is special in pi: its stored catalog replaces the built-in
  // list instead of overlaying it, so builtins must survive the bridge too.
  it.each([
    ["anthropic", "claude-opus-4-5"],
    ["openrouter", "anthropic/claude-sonnet-4.5"],
  ])("exposes muaddib's pi.dev catalog to the per-session ModelRuntime (%s)", async (provider, builtinId) => {
    const model = bridgeModel(`bridge-test-9-${provider}`, provider);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ models: [model] }), {
            status: 200,
            headers: { "last-modified": new Date(Date.now() + 86_400_000).toUTCString() },
          }),
      ),
    );
    // Memory-only refresh (no cachePath): nothing is written to a muaddib home.
    await modelCatalog.refresh([provider], { maxAgeMs: 0 });

    // Per-session runtimes exist for credential isolation, but must agree with
    // the process-wide registry about which models exist. pi snapshots the
    // store when the runtime is built, hence refresh-then-create.
    const store = AuthStore.inMemory({ [provider]: { type: "api_key", key: "sk-test" } });
    const runtime = await store.getModelRuntime();

    expect(runtime.getModel(provider, model.id)).toBeDefined();
    expect(runtime.getModel(provider, builtinId)).toBeDefined();
  });

  it("applies the overlay for providers with no credential", async () => {
    // pi's Models.refresh() no longer gates on a resolvable credential, so the
    // pi.dev overlay lands even for uncredentialed providers. Pinned so an
    // upstream change to that behavior is caught here rather than in production.
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ models: [bridgeModel("claude-bridge-test-uncredentialed")] }), {
            status: 200,
            headers: { "last-modified": new Date(Date.now() + 86_400_000).toUTCString() },
          }),
      ),
    );
    await modelCatalog.refresh(["anthropic"], { maxAgeMs: 0 });

    const runtime = await AuthStore.inMemory({}).getModelRuntime();

    expect(runtime.getModel("anthropic", "claude-bridge-test-uncredentialed")).toBeDefined();
    expect(runtime.getModel("anthropic", "claude-opus-4-5")).toBeDefined();
  });
});

describe("SubscriptionAuth", () => {
  const openai = piAiModels.getModel("openai", "gpt-4o-mini")!;
  const context = { messages: [] };
  let dir: string | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  /** A pi-style auth.json holding a Sign in with ChatGPT `openai` login next to an unrelated `!command` key. */
  function piAuthFile(openaiCredential: Record<string, unknown>): string {
    dir = makeTempDir();
    const path = join(dir, "pi-auth.json");
    writeFileSync(path, JSON.stringify({
      openai: openaiCredential,
      anthropic: { type: "api_key", key: `!touch ${join(dir, "command-ran")}` },
    }));
    return path;
  }

  function chatGptLogin(access: string, expires: number): Record<string, unknown> {
    return { type: "oauth", access, refresh: "refresh-1", expires, clientId: "client-1", scopes: ["openid"] };
  }

  function subscriptionsFor(authFile: string, logger = NOOP_LOGGER): SubscriptionAuth {
    return SubscriptionAuth.fromConfig({ openai: { authFile } }, logger);
  }

  it("rejects malformed config and providers without a subscription login", () => {
    expect(() => SubscriptionAuth.fromConfig({ openai: { authFile: "" } }, NOOP_LOGGER)).toThrow(/authFile/);
    expect(() => SubscriptionAuth.fromConfig({ deepseek: { authFile: "/x" } }, NOOP_LOGGER)).toThrow(/subscription login/);
    // OpenAI Codex is subscription-only: there would be no API key to fall back on.
    expect(() => SubscriptionAuth.fromConfig({ "openai-codex": { authFile: "/x" } }, NOOP_LOGGER)).toThrow(/API key/);
    expect(() => SubscriptionAuth.fromConfig({ openai: { authFile: "/x", arcs: "a##b" as never } }, NOOP_LOGGER))
      .toThrow(/arcs/);
    // A typo must not silently widen the subscription to every arc.
    expect(() => SubscriptionAuth.fromConfig({ openai: { authFile: "/x", arc: ["a##b"] } as never }, NOOP_LOGGER))
      .toThrow(/unknown field.*arc/);
    const documented = SubscriptionAuth.fromConfig({ _comment: "docs" } as never, NOOP_LOGGER);
    expect(documented.covers("_comment")).toBe(false);
  });

  it("refreshes an expired login in place in the shared auth file", async () => {
    const path = piAuthFile(chatGptLogin("stale-access", Date.now() - 1_000));
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      access_token: "fresh-access",
      refresh_token: "refresh-2",
      scope: "openid offline_access chatgpt.tokens.use.direct",
      expires_in: 3600,
    })));
    vi.stubGlobal("fetch", fetchMock);

    expect(await subscriptionsFor(path).getAuth("openai")).toEqual({ apiKey: "fresh-access" });

    // The provider rotated the refresh token: pi must find the new one in its own file.
    const stored = loadCredentialsFile(path);
    expect(stored.openai).toMatchObject({ type: "oauth", access: "fresh-access", refresh: "refresh-2" });
    expect(stored.anthropic).toEqual({ type: "api_key", key: `!touch ${join(dir!, "command-ran")}` });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Other apps' credentials in the shared file are never resolved.
    expect(existsSync(join(dir!, "command-ran"))).toBe(false);
  });

  it("does not pass off an API key stored in the shared file as the subscription", async () => {
    const path = piAuthFile({ type: "api_key", key: "sk-pi" });
    const warn = vi.fn();

    expect(await subscriptionsFor(path, { ...NOOP_LOGGER, warn }).getAuth("openai")).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no OAuth login for 'openai'"));
  });

  async function drain(stream: AsyncIterable<AssistantMessageEvent>): Promise<string[]> {
    const types: string[] = [];
    for await (const event of stream) {
      types.push(event.type);
    }
    return types;
  }

  it("pays with the subscription and replays a failed attempt on the API key, then cools down", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const subscriptions = subscriptionsFor(piAuthFile(chatGptLogin("sub-token", Date.now() + 3_600_000)));
    let subscriptionWorks = true;
    const keys: Array<string | undefined> = [];
    vi.spyOn(piAiModels, "streamSimple").mockImplementation((_model, _context, options) => {
      keys.push(options?.apiKey);
      if (options?.apiKey === "sub-token" && !subscriptionWorks) {
        return errorStream("429 subscription_sharing_usage_limit_exceeded")();
      }
      return textStream(`paid by ${options?.apiKey}`)();
    });
    const run = async () => {
      const stream = streamSimpleWithSubscription(subscriptions, openai, context, { apiKey: "sk-api" });
      const events = await drain(stream);
      const result = await stream.result();
      return { events, text: result.content[0]?.type === "text" ? result.content[0].text : result.errorMessage };
    };

    expect(await run()).toEqual({
      events: ["start", "text_start", "text_delta", "text_end", "done"],
      text: "paid by sub-token",
    });

    subscriptionWorks = false;
    expect((await run()).text).toBe("paid by sk-api");
    expect(keys.splice(0)).toEqual(["sub-token", "sub-token", "sk-api"]);

    // Cooling down: straight to the API key.
    expect((await run()).text).toBe("paid by sk-api");
    expect(keys.splice(0)).toEqual(["sk-api"]);

    subscriptionWorks = true;
    vi.setSystemTime(Date.now() + 11 * 60_000);
    expect((await run()).text).toBe("paid by sub-token");
  });

  it("refuses an OAuth login as the fallback key, which would bypass the arc whitelist", async () => {
    const subscriptions = subscriptionsFor(piAuthFile(chatGptLogin("sub-token", Date.now() + 3_600_000)));
    const store = AuthStore.inMemory({ openai: chatGptLogin("muaddib-token", Date.now() + 3_600_000) as never }, subscriptions);

    await expect(store.getApiKey("openai")).rejects.toThrow(/needs an API key/);
  });

  it("pays only for the whitelisted arcs' requests", async () => {
    const path = piAuthFile(chatGptLogin("sub-token", Date.now() + 3_600_000));
    const subscriptions = SubscriptionAuth.fromConfig({ openai: { authFile: path, arcs: ["libera##pantheon"] } }, NOOP_LOGGER);
    const authIn = (arc?: string) => withCostSpan("test", arc ? { arc } : {}, () => subscriptions.getAuth("openai"));

    expect(await authIn("libera##pantheon")).toEqual({ apiKey: "sub-token" });
    expect(await authIn("libera##hplusroadmap")).toBeUndefined();
    expect(await authIn()).toBeUndefined();
    expect(await subscriptions.getAuth("openai")).toBeUndefined();
  });

  it("passes failures through when output already started or there is no API key to fall back on", async () => {
    const subscriptions = subscriptionsFor(piAuthFile(chatGptLogin("sub-token", Date.now() + 3_600_000)));
    const midStreamFailure = () => {
      const stream = createAssistantMessageEventStream();
      const partial = makeAssistantMessage("half");
      queueMicrotask(() => {
        stream.push({ type: "start", partial });
        stream.push({ type: "text_start", contentIndex: 0, partial });
        stream.push({
          type: "error",
          reason: "error",
          error: { ...partial, stopReason: "error", errorMessage: "connection reset" },
        });
      });
      return stream;
    };
    const streamSimple = vi.spyOn(piAiModels, "streamSimple").mockImplementationOnce(midStreamFailure);

    const midStream = streamSimpleWithSubscription(subscriptions, openai, context, { apiKey: "sk-api" });
    expect((await midStream.result()).errorMessage).toBe("connection reset");

    streamSimple.mockImplementationOnce(errorStream("401 expired"));
    const noFallback = streamSimpleWithSubscription(subscriptions, openai, context, {});
    expect((await noFallback.result()).errorMessage).toBe("401 expired");
    expect(streamSimple).toHaveBeenCalledTimes(2);
  });
});
