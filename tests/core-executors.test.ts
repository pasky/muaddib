import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuthStore } from "../src/auth/auth-store.js";
import { createDefaultToolExecutors as createDefaultToolExecutorsRaw } from "../src/agent/tools/baseline-tools.js";
import { createDefaultShareArtifactExecutor } from "../src/agent/tools/artifact.js";
import { createDefaultOracleExecutor as createDefaultOracleExecutorRaw } from "../src/agent/tools/oracle.js";
import {
  isUrlTrustedInArc,
  recordNetworkTrustEvent,
} from "../src/agent/network-boundary.js";
import { currentCostSpan, recordUsage, withCostSpan } from "../src/cost/cost-span.js";
import { LLM_CALL_TYPE } from "../src/cost/llm-call-type.js";
import { PiAiModelAdapter } from "../src/models/pi-ai-model-adapter.js";
import { resetWebRateLimiters, radiusRetryConfig } from "../src/agent/tools/web.js";

// Guarded host-side fetches use undici's fetch; route it through the global one, which tests spy on.
vi.mock("undici", async (importOriginal) => ({
  ...await importOriginal<typeof import("undici")>(),
  fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
}));

const tempDirs: string[] = [];
const originalRadiusRetryDelays = [...radiusRetryConfig.delaysMs];
const RADIUS_SEARCH_URL = "https://radius.pi.dev/v1/search";
const RADIUS_FETCH_URL = "https://radius.pi.dev/v1/web_fetch";

function radiusFetchResponse(fullContent: string): Response {
  return Response.json({ results: [{ url: "https://example.com/", text: "excerpt", fullContent }], errors: [] });
}
const originalMuaddibHome = process.env.MUADDIB_HOME;
const TEST_ARC = "test-arc";

beforeEach(async () => {
  resetWebRateLimiters();
  const muaddibHome = await mkdtemp(join(tmpdir(), "muaddib-ts-home-"));
  tempDirs.push(muaddibHome);
  process.env.MUADDIB_HOME = muaddibHome;
});

afterEach(async () => {
  vi.restoreAllMocks();
  radiusRetryConfig.delaysMs = [...originalRadiusRetryDelays];
  process.env.MUADDIB_HOME = originalMuaddibHome;
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeArtifactsDir(): Promise<{ dir: string; artifactsPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "muaddib-ts-artifacts-"));
  tempDirs.push(dir);
  const artifactsPath = join(dir, "artifacts");
  await mkdir(artifactsPath, { recursive: true });
  return { dir, artifactsPath };
}

function extractSharedUrl(result: string): string {
  const parts = result.split(": ");
  return parts[parts.length - 1];
}

function extractFilenameFromViewerUrl(url: string): string {
  const parsed = new URL(url);
  return decodeURIComponent(parsed.search.slice(1));
}

function createDefaultToolExecutors(options: Record<string, unknown> = {}) {
  return createDefaultToolExecutorsRaw({
    modelAdapter: new PiAiModelAdapter(),
    authStorage: AuthStore.inMemory({ radius: { type: "api_key", key: "radius-key-123" } }),
    arc: TEST_ARC,
    ...(options as any),
  });
}

async function trustUrl(url: string, arc = TEST_ARC, now = new Date()): Promise<void> {
  await recordNetworkTrustEvent(arc, {
    source: "approval",
    rawUrl: url,
  }, now);
}

function createDefaultOracleExecutor(options: Record<string, unknown> = {}, invocation?: any) {
  return createDefaultOracleExecutorRaw({
    modelAdapter: new PiAiModelAdapter(),
    authStorage: AuthStore.inMemory(),
    arc: TEST_ARC,
    ...(options as any),
  } as any, invocation);
}

describe("core tool executors artifact support", () => {
  it("share_artifact reads file from sandbox and publishes as artifact preserving extension", async () => {
    const { artifactsPath } = await makeArtifactsDir();
    const logger = { info: vi.fn() };

    const mockReadFile = vi.fn(async () => Buffer.from("hello from sandbox"));
    const executor = createDefaultShareArtifactExecutor(
      {
        toolsConfig: { artifacts: { path: artifactsPath, url: "https://example.com/artifacts" } },
        logger: logger as any,
      },
      mockReadFile,
    );

    const result = await executor({ file_path: "/workspace/report.csv" });

    expect(mockReadFile).toHaveBeenCalledWith("/workspace/report.csv");
    expect(result.startsWith("Artifact shared: https://example.com/artifacts/?")).toBe(true);
    expect(result.endsWith(".csv")).toBe(true);

    const artifactUrl = extractSharedUrl(result);
    const filename = extractFilenameFromViewerUrl(artifactUrl);
    const content = await readFile(join(artifactsPath, filename), "utf-8");
    expect(content).toBe("hello from sandbox");

    const indexHtml = await readFile(join(artifactsPath, "index.html"), "utf-8");
    expect(indexHtml).toContain("<title>Artifact Viewer</title>");
    expect(indexHtml).toContain("Download raw file");

    // Hardening: uploads dir must never serve server-side scripts (direct
    // paths bypass the /? viewer and would otherwise hit mod_php).
    const htaccess = await readFile(join(artifactsPath, ".htaccess"), "utf-8");
    expect(htaccess).toContain('FilesMatch "\\.(?:php\\d*|phar|phps|phtml|pht)$"');
    expect(htaccess).toContain("Require all denied");
    expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/^Created artifact file: /));
  });

  it("share_artifact refuses server-executable extensions instead of publishing a broken URL", async () => {
    const { artifactsPath } = await makeArtifactsDir();
    const mockReadFile = vi.fn(async () => Buffer.from("<?php echo 1; ?>"));
    const executor = createDefaultShareArtifactExecutor(
      {
        toolsConfig: { artifacts: { path: artifactsPath, url: "https://example.com/artifacts" } },
      },
      mockReadFile,
    );

    for (const ext of [".php", ".php5", ".phtml", ".phar", ".phps", ".pht", ".PHP"]) {
      await expect(executor({ file_path: `/workspace/evil${ext}` })).rejects.toThrow(
        /server-executable extension/,
      );
    }
  });

  it("share_artifact repairs a stale or deleted .htaccess on every publish", async () => {
    const { artifactsPath } = await makeArtifactsDir();
    const mockReadFile = vi.fn(async () => Buffer.from("payload"));
    const executor = createDefaultShareArtifactExecutor(
      {
        toolsConfig: { artifacts: { path: artifactsPath, url: "https://example.com/artifacts" } },
      },
      mockReadFile,
    );

    await executor({ file_path: "/workspace/first.txt" });

    const htaccessPath = join(artifactsPath, ".htaccess");
    await writeFile(htaccessPath, "# attacker-neutralized\n", "utf-8");
    await rm(join(artifactsPath, "index.html"));

    await executor({ file_path: "/workspace/second.txt" });

    const htaccess = await readFile(htaccessPath, "utf-8");
    expect(htaccess).toContain("Require all denied");
    const indexHtml = await readFile(join(artifactsPath, "index.html"), "utf-8");
    expect(indexHtml).toContain("<title>Artifact Viewer</title>");
  });

  it("fails fast when share_artifact is called without artifacts config", async () => {
    const mockReadFile = vi.fn(async () => Buffer.from("data"));
    const executor = createDefaultShareArtifactExecutor(
      {},
      mockReadFile,
    );

    await expect(executor({ file_path: "/workspace/file.txt" })).rejects.toThrow(
      "Artifact tools require tools.artifacts.path and tools.artifacts.url configuration.",
    );
  });


});

describe("core tool executors webpage secret header support", () => {
  it("visit_webpage auto-trusts URLs with harness-provided auth headers (no prior trust needed)", async () => {
    const privateUrl = "https://files.slack.com/files-pri/T123/F456/report.txt";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;

      if (url === privateUrl && init?.method === "HEAD") {
        expect(headers.Authorization).toBe("Bearer xoxb-secret");
        return new Response("", {
          status: 200,
          headers: {
            "content-type": "text/plain",
          },
        });
      }

      if (url === privateUrl) {
        expect(headers.Authorization).toBe("Bearer xoxb-secret");
        return new Response("private file contents", {
          status: 200,
          headers: {
            "content-type": "text/plain",
          },
        });
      }

      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const executors = createDefaultToolExecutors({
      secrets: {
        http_header_prefixes: {
          "https://files.slack.com/": {
            Authorization: "Bearer xoxb-secret",
          },
        },
      },
    });

    const result = await executors.visitWebpage(privateUrl);

    expect(result).toContain("## Content from https://files.slack.com/files-pri/T123/F456/report.txt");
    expect(result).toContain("private file contents");
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect((globalThis.fetch as any).mock.calls.map((call: unknown[]) => String(call[0]))).toEqual([privateUrl, privateUrl]);
  });
});

describe("core tool executors oracle support", () => {
  it("oracle fails fast when model config is missing", async () => {
    const executors = createDefaultToolExecutors();

    await expect(
      executors.oracle({
        query: "What should I do?",
      }),
    ).rejects.toThrow("oracle tool requires tools.oracle.model configuration.");
  });

  it("oracle validates non-empty query", async () => {
    const executors = createDefaultToolExecutors({
      toolsConfig: { oracle: { model: "openai:gpt-4o-mini" } },
    });

    await expect(
      executors.oracle({
        query: "   ",
      }),
    ).rejects.toThrow("oracle.query must be non-empty.");
  });
});

// Module-level state for SessionRunner mock (vi.mock hoists, so these must be at module scope)
const oracleMock = {
  promptFn: vi.fn(),
  capturedOptions: undefined as any,
};

vi.mock("../src/agent/session-runner.js", () => {
  return {
    SessionRunner: class MockSessionRunner {
      constructor(options: any) {
        oracleMock.capturedOptions = options;
      }
      async prompt(query: string, opts?: any) {
        return oracleMock.promptFn(query, opts);
      }
    },
  };
});

describe("oracle executor with invocation context", () => {
  beforeEach(() => {
    oracleMock.capturedOptions = undefined;
    oracleMock.promptFn = vi.fn();
  });

  it("reuses the parent tool set working directory and filters excluded tools", async () => {
    oracleMock.promptFn.mockResolvedValue({ text: "oracle answer", stopReason: "stop" });

    const parentDispose = vi.fn();
    const getToolSet = vi.fn(() => ({
      tools: [
        { name: "web_search" },
        { name: "oracle" },
        { name: "bash" },
        { name: "visit_webpage" },
      ] as any[],
      dispose: parentDispose,
      systemPromptSuffix: "Filesystem: $HOME=/workspace persists across sessions.",
      systemPromptRunContext: "Your working directory in this session: /workspace/.sessions/session-parent",
      sessionRecordDir: "/tmp/session-parent",
    }));

    const executor = createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini" } }, logger: { info: vi.fn() } },
      {
        conversationContext: [{ role: "user", content: "prior context" }],
        getToolSet,
      },
    );

    const result = await executor({ query: "test query" });

    expect(result).toBe("oracle answer");
    expect(getToolSet).toHaveBeenCalledOnce();

    // Verify excluded tools were filtered out
    const toolNames = oracleMock.capturedOptions.toolSet.tools.map((t: any) => t.name);
    expect(toolNames).toContain("web_search");
    expect(toolNames).toContain("bash");
    expect(toolNames).toContain("visit_webpage");
    expect(toolNames).not.toContain("oracle");
    expect(oracleMock.capturedOptions.toolSet.systemPromptSuffix).toBe("Filesystem: $HOME=/workspace persists across sessions.");
    expect(oracleMock.capturedOptions.toolSet.systemPromptRunContext).toBe("Your working directory in this session: /workspace/.sessions/session-parent");
    expect(oracleMock.capturedOptions.toolSet.sessionRecordDir).toBe("/tmp/session-parent");
    expect(oracleMock.capturedOptions.toolSet.dispose).toBeUndefined();
    expect(oracleMock.capturedOptions.sessionFile).toMatch(/^\/tmp\/session-parent\/oracle-[0-9a-f]{8}\.session-record\.jsonl$/u);
    expect(parentDispose).not.toHaveBeenCalled();
    // oracle and deep_research are excluded to prevent recursion
  });

  it("appends nested tool summary generated under a TOOL_SUMMARY cost span within the oracle's", async () => {
    const sessionMessages: any[] = [
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "web_search",
        isError: false,
        content: [{ type: "text", text: "Search results" }],
      },
    ];
    // The runner's followUp records its usage under the current cost span,
    // which must sit within the oracle's: the oracle session's limits read it.
    let summaryParentSpan: string | undefined;
    const followUp = vi.fn(async () => {
      summaryParentSpan = currentCostSpan()?.parent?.name;
      recordUsage(LLM_CALL_TYPE.TOOL_SUMMARY, "openai:gpt-4o-mini", {
        input: 3,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 5,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
      });
      return "Used web_search for current references.";
    });

    oracleMock.promptFn.mockResolvedValue({
      text: "oracle answer",
      stopReason: "stop",
      followUp,
      session: {
        messages: sessionMessages,
        sessionManager: { getBranch: () => sessionMessages.map((message) => ({ type: "message", message })) },
        dispose: vi.fn(),
      },
    });

    const executor = createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini" } }, logger: { info: vi.fn(), debug: vi.fn(), error: vi.fn() } },
      {
        conversationContext: [],
        getToolSet: () => ({
          tools: [{ name: "web_search", persistType: "summary" }] as any[],
          systemPromptSuffix: "Filesystem: $HOME=/workspace persists across sessions.",
          sessionRecordDir: "/tmp/session-parent",
        }),
      },
    );

    let output = "";
    await withCostSpan("execute", { arc: TEST_ARC }, async (span) => {
      output = await executor({ query: "research this" });
      expect(span.allEntries()).toMatchObject([
        {
          callType: LLM_CALL_TYPE.TOOL_SUMMARY,
          spanName: LLM_CALL_TYPE.TOOL_SUMMARY,
          model: "openai:gpt-4o-mini",
          usage: { input: 3, output: 2, cost: { total: 0.01 } },
        },
      ]);
    });

    expect(output).toBe("oracle answer\n\nUsed web_search for current references.");
    expect(summaryParentSpan).toBe(LLM_CALL_TYPE.ORACLE);
    expect(followUp).toHaveBeenCalledWith(expect.stringContaining("web_search"), { maxThinkingLevel: "low" });
    expect(followUp).toHaveBeenCalledWith(expect.stringContaining("Use session_query id `session-parent/oracle-"), { maxThinkingLevel: "low" });
  });

  it("passes conversation context and configured thinkingLevel to SessionRunner.prompt", async () => {
    oracleMock.promptFn.mockResolvedValue({ text: "deep answer", stopReason: "stop" });

    const context = [
      { role: "user" as const, content: "earlier message" },
      { role: "assistant" as const, content: "earlier reply" },
    ];

    const executor = createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini", thinkingLevel: "medium" } }, logger: { info: vi.fn() } },
      {
        conversationContext: context,
        getToolSet: () => ({ tools: [], dispose: undefined }),
      },
    );

    await executor({ query: "analyze this" });

    expect(oracleMock.promptFn).toHaveBeenCalledWith("analyze this", {
      contextMessages: context,
      thinkingLevel: "medium",
    });
  });

  it("passes configured session limits to the subagent session verbatim", async () => {
    oracleMock.promptFn.mockResolvedValue({ text: "answer", stopReason: "stop" });
    const invocation = {
      conversationContext: [],
      getToolSet: () => ({ tools: [], dispose: undefined }),
    };

    await createDefaultOracleExecutor(
      {
        toolsConfig: {
          oracle: { model: "openai:gpt-4o-mini", sessionLimits: { maxContextLength: 200_000, maxCostUsd: 3 } },
        },
        logger: { info: vi.fn() },
      },
      invocation,
    )({ query: "q" });
    expect(oracleMock.capturedOptions.sessionLimits).toEqual({ maxContextLength: 200_000, maxCostUsd: 3 });

    // Unconfigured stays unconfigured — no hidden ceiling injected here.
    await createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini" } }, logger: { info: vi.fn() } },
      invocation,
    )({ query: "q" });
    expect(oracleMock.capturedOptions.sessionLimits).toBeUndefined();
  });

  it("fails fast on invalid configured thinkingLevel", async () => {
    const executor = createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini", thinkingLevel: "turbo" as any } }, logger: { info: vi.fn() } },
      {
        conversationContext: [],
        getToolSet: () => ({ tools: [], dispose: undefined }),
      },
    );

    await expect(executor({ query: "analyze this" })).rejects.toThrow(
      "Invalid tools.oracle.thinkingLevel 'turbo'. Valid values: off, minimal, low, medium, high, xhigh",
    );
  });

  it("logs CONSULTING ORACLE on entry and Oracle response on success", async () => {
    oracleMock.promptFn.mockResolvedValue({ text: "sage wisdom", stopReason: "stop" });

    const infoLog = vi.fn();
    const logger = { info: infoLog, debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const executor = createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini" } }, logger },
      { conversationContext: [], getToolSet: () => ({ tools: [], dispose: undefined }) },
    );

    await executor({ query: "deep question" });

    expect(infoLog).toHaveBeenCalledWith(
      expect.stringContaining("CONSULTING ORACLE: deep question"),
    );
    expect(infoLog).toHaveBeenCalledWith(
      expect.stringContaining("Oracle response: sage wisdom"),
    );
  });

  it("propagates runtime errors and logs Oracle failed", async () => {
    oracleMock.promptFn.mockRejectedValue(new Error("connection refused"));

    const infoLog = vi.fn();
    const logger = { info: infoLog, debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const executor = createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini" } }, logger },
      { conversationContext: [], getToolSet: () => ({ tools: [], dispose: undefined }) },
    );

    await expect(executor({ query: "will fail" })).rejects.toThrow("connection refused");
    expect(infoLog).toHaveBeenCalledWith(
      expect.stringContaining("Oracle failed: connection refused"),
    );
  });

  it("returns iteration exhaustion message instead of throwing", async () => {
    oracleMock.promptFn.mockRejectedValue(new Error("Exceeded max iteration limit"));

    const infoLog = vi.fn();
    const logger = { info: infoLog, debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const executor = createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini" } }, logger },
      { conversationContext: [], getToolSet: () => ({ tools: [], dispose: undefined }) },
    );

    const result = await executor({ query: "complex task" });

    expect(result).toMatch(/^Oracle exhausted iterations:/);
    expect(infoLog).toHaveBeenCalledWith(
      expect.stringContaining("Oracle exhausted:"),
    );
  });

  it("returns the refusal text to the caller instead of throwing, without refusal fallback", async () => {
    oracleMock.promptFn.mockRejectedValue(
      new Error("Model refused the request: This content was flagged for possible cybersecurity risk."),
    );

    const infoLog = vi.fn();
    const logger = { info: infoLog, debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const executor = createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini" } }, logger },
      { conversationContext: [], getToolSet: () => ({ tools: [], dispose: undefined }) },
    );

    const result = await executor({ query: "security question" });

    expect(result).toBe(
      "Oracle refused the request: This content was flagged for possible cybersecurity risk.",
    );
    expect(infoLog).toHaveBeenCalledWith(expect.stringContaining("Oracle refused:"));
    // The oracle never falls back to another model on refusal.
    expect(oracleMock.promptFn).toHaveBeenCalledTimes(1);
    expect(oracleMock.promptFn.mock.calls[0][1]).not.toHaveProperty("refusalFallbackModels");
  });

  it("reports a refusal even when the response merely quotes safety wording", async () => {
    oracleMock.promptFn.mockResolvedValue({
      text: "Your prompt was flagged for possible cybersecurity risk by OpenAI; here is why...",
      stopReason: "stop",
    });

    const executor = createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini" } }, logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } },
      { conversationContext: [], getToolSet: () => ({ tools: [], dispose: undefined }) },
    );

    // A successful answer that talks about refusals is returned verbatim.
    expect(await executor({ query: "explain the filter" })).toBe(
      "Your prompt was flagged for possible cybersecurity risk by OpenAI; here is why...",
    );
  });

  it("works without invocation context (zero tools, no conversation context)", async () => {
    oracleMock.promptFn.mockResolvedValue({ text: "bare answer", stopReason: "stop" });

    const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const executor = createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini" } }, logger },
    );

    const result = await executor({ query: "no context" });

    expect(result).toBe("bare answer");
    expect(oracleMock.capturedOptions.toolSet.tools).toEqual([]);
    expect(oracleMock.promptFn).toHaveBeenCalledWith("no context", {
      contextMessages: undefined,
      thinkingLevel: "high",
    });
  });

  it("passes logger to SessionRunner for nested LLM I/O visibility", async () => {
    oracleMock.promptFn.mockResolvedValue({ text: "ok", stopReason: "stop" });

    const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const executor = createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini" } }, logger },
      { conversationContext: [], getToolSet: () => ({ tools: [], dispose: undefined }) },
    );

    await executor({ query: "test" });

    expect(oracleMock.capturedOptions.logger).toBe(logger);
  });

  it("disposes the session returned by SessionRunner on success", async () => {
    const disposeFn = vi.fn();
    oracleMock.promptFn.mockResolvedValue({ text: "ok", stopReason: "stop", session: { dispose: disposeFn } });

    const executor = createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini" } }, logger: { info: vi.fn() } },
      { conversationContext: [], getToolSet: () => ({ tools: [], dispose: undefined }) },
    );

    await executor({ query: "test" });
    expect(disposeFn).toHaveBeenCalledOnce();
  });

  it("disposes the session even when prompt throws", async () => {
    // For the error path where result is undefined, session?.dispose() is a no-op.
    oracleMock.promptFn.mockRejectedValueOnce(new Error("boom"));

    const executor = createDefaultOracleExecutor(
      { toolsConfig: { oracle: { model: "openai:gpt-4o-mini" } }, logger: { info: vi.fn() } },
      { conversationContext: [], getToolSet: () => ({ tools: [], dispose: undefined }) },
    );

    // On error path, result is undefined so dispose is a safe no-op — no crash
    await expect(executor({ query: "will fail" })).rejects.toThrow("boom");
  });
});

describe("deep research executor", () => {
  beforeEach(() => {
    oracleMock.capturedOptions = undefined;
    oracleMock.promptFn = vi.fn().mockResolvedValue({ text: "research answer", stopReason: "stop" });
  });

  async function deepResearchToolNames(urlAllowRegexes: string[]): Promise<string[]> {
    const executors = createDefaultToolExecutors({
      serverTag: "libera",
      channelName: "#open",
      logger: { info: vi.fn() },
      toolsConfig: {
        deepResearch: { model: "openai:gpt-4o-mini" },
        gondolin: { arcs: { "*": { urlAllowRegexes } } },
      },
    });
    await expect(executors.deepResearch({ query: "topic" })).resolves.toBe("research answer");
    return oracleMock.capturedOptions.toolSet.tools.map((tool: any) => tool.name);
  }

  it("omits request_network_access when all URLs are auto-approved", async () => {
    expect(await deepResearchToolNames([".*"])).toEqual(["web_search", "visit_webpage"]);
  });

  it("keeps request_network_access under targeted allow rules", async () => {
    expect(await deepResearchToolNames(["^https://pypi\\.org/.*$"]))
      .toEqual(["web_search", "visit_webpage", "request_network_access"]);
  });

  it("disposes the session returned by SessionRunner", async () => {
    const disposeFn = vi.fn();
    oracleMock.promptFn.mockResolvedValue({ text: "research answer", stopReason: "stop", session: { dispose: disposeFn } });
    await deepResearchToolNames([".*"]);
    expect(disposeFn).toHaveBeenCalledOnce();
  });
});

describe("core tool executors web_search support", () => {
  it("web_search queries Radius, formats results and seeds trust for result URLs", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(RADIUS_SEARCH_URL);
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer radius-key-123");
      expect(JSON.parse(String(init?.body))).toEqual({ query: "cats", objective: "Learn what cats are." });
      return Response.json({
        results: [
          { url: "https://example.com/docs?topic=felines", title: "Cats", text: "All about cats", publishDate: "2026-12-01" },
          { url: "ftp://example.org/file", title: "FTP", text: "ignored for trust" },
        ],
      });
    });

    const executors = createDefaultToolExecutors({});
    const result = await executors.webSearch("cats", " Learn what cats are. ");
    expect(result).toBe(
      "## Search Results\n\n### Cats\nURL: https://example.com/docs?topic=felines\nPublished: 2026-12-01\nAll about cats" +
      "\n\n### FTP\nURL: ftp://example.org/file\nignored for trust",
    );
    expect(await isUrlTrustedInArc(TEST_ARC, "https://example.com/docs?another=1")).toBe(true);
  });

  it("web_search returns friendly message for no results", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ results: [] }));
    const executors = createDefaultToolExecutors({});
    const result = await executors.webSearch("xyznonexistent");
    expect(result).toBe("No search results found. Try a different query.");
  });

  it("web_search throws on Radius errors (e.g. out of credit)", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response('{"error":"insufficient credit"}', { status: 402 }),
    );

    const executors = createDefaultToolExecutors({});
    await expect(executors.webSearch("test")).rejects.toThrow('web_search failed: Radius HTTP 402: {"error":"insufficient credit"}');
  });

  it("web_search does not seed trust from a malformed response", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ results: [{ url: "https://example.com/docs", title: "No text" }] }),
    );
    const executors = createDefaultToolExecutors({});
    await expect(executors.webSearch("test")).rejects.toThrow();
    expect(await isUrlTrustedInArc(TEST_ARC, "https://example.com/docs")).toBe(false);
  });

  it("web_search and visit_webpage bound everything Radius returns", async () => {
    await trustUrl("https://example.com/page");
    const huge = "x".repeat(100_000);
    const executors = createDefaultToolExecutors({ toolsConfig: { web: { maxWebContentLength: 1000 } } });
    const respond = (payload: unknown) => vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
      init?.method === "HEAD"
        ? new Response("", { headers: { "content-type": "text/html" } })
        : Response.json(payload));

    respond({ results: [{ url: "https://example.com/", title: "T", text: huge }] });
    const search = await executors.webSearch("test");
    expect(search).toContain("..._Content truncated_...");
    expect(search.length).toBeLessThan(1200);

    respond({ results: [{ url: "https://example.com/page", text: "Body", warnings: [huge], finalUrl: `https://example.org/${huge}` }], errors: [] });
    const page = await executors.visitWebpage("https://example.com/page") as string;
    expect(page).toContain("Body");
    expect(page.length).toBeLessThan(6000);

    respond({ results: [], errors: [{ url: "https://example.com/page", message: huge }] });
    const error = await executors.visitWebpage("https://example.com/page").then(() => undefined, (e: Error) => e);
    expect(error!.message.length).toBeLessThan(3000);
  });

  it("web_search reports invalid JSON from Radius", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("<html>oops", { status: 200 }));
    const executors = createDefaultToolExecutors({});
    await expect(executors.webSearch("test")).rejects.toThrow("web_search failed: Radius returned invalid JSON: <html>oops");
  });

  it("web_search validates non-empty query", async () => {
    const executors = createDefaultToolExecutors({});
    await expect(executors.webSearch("   ")).rejects.toThrow("web_search.query must be non-empty");
  });

  it("web_search requires a Radius API key", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const executors = createDefaultToolExecutors({ authStorage: AuthStore.inMemory() });
    await expect(executors.webSearch("test")).rejects.toThrow("web_search requires a Radius API key (auth.json key 'radius').");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("core tool executors request_network_access support", () => {
  it("records approved URLs into the current arc trust ledger", async () => {
    const networkAccessApprover = vi.fn(async (request: {
      arc: string;
      url: string;
      canonicalUrl: string;
      reason?: string;
    }) => ({
      approved: true,
      message: `approved ${request.canonicalUrl}`,
    }));

    const executors = createDefaultToolExecutors({ networkAccessApprover });
    const result = await executors.requestNetworkAccess({
      url: "https://Example.com/docs?page=1",
      reason: "Need docs",
    });

    expect(networkAccessApprover).toHaveBeenCalledWith({
      arc: TEST_ARC,
      url: "https://Example.com/docs?page=1",
      canonicalUrl: "https://example.com/docs",
      reason: "Need docs",
    });
    expect(result).toBe("approved https://example.com/docs");
    expect(await isUrlTrustedInArc(TEST_ARC, "https://example.com/docs?section=2")).toBe(true);
  });

  it("auto-approves matching URLs from gondolin arc regex config", async () => {
    const executors = createDefaultToolExecutors({
      serverTag: "slack:Corp",
      channelName: "#release",
      toolsConfig: {
        gondolin: {
          arcs: {
            "slack:Corp##release": {
              urlAllowRegexes: ["^https://example\\.com/.*$"],
            },
          },
        },
      },
    });

    const result = await executors.requestNetworkAccess({
      url: "https://Example.com/docs?page=1",
      reason: "Need docs",
    });

    expect(result).toBe("Network access auto-approved by config for https://example.com/docs.");
    expect(await isUrlTrustedInArc(TEST_ARC, "https://example.com/docs?section=2")).toBe(true);
  });

  it("errors when no harness approver is provided", async () => {
    const executors = createDefaultToolExecutors({});
    await expect(
      executors.requestNetworkAccess({
        url: "https://example.com/docs?page=1",
      }),
    ).rejects.toThrow("request_network_access requires a harness-provided networkAccessApprover.");
  });
});

describe("core tool executors visit_webpage support", () => {
  it("visit_webpage rejects untrusted URLs", async () => {
    const executors = createDefaultToolExecutors({});
    await expect(executors.visitWebpage("https://example.com/blocked")).rejects.toThrow(/Network access denied/);
  });

  it("visit_webpage fetches full page content via Radius web_fetch with the query as objective", async () => {
    await trustUrl("https://example.com/page");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      if (url === RADIUS_FETCH_URL) {
        expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer radius-key-123");
        expect(JSON.parse(String(init?.body))).toEqual({
          urls: ["https://example.com/page"],
          output: "full",
          objective: "pricing",
        });
        return radiusFetchResponse("# Page Title\nSome content");
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const executors = createDefaultToolExecutors({});
    const result = await executors.visitWebpage("https://example.com/page#section-2", "pricing");
    expect(result).toBe("## Content from https://example.com/page#section-2\n\n# Page Title\nSome content");
  });

  it("visit_webpage keeps Radius warnings and final URL outside transcription, falling back to excerpts", async () => {
    await trustUrl("https://example.com/page");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      return Response.json({
        results: [{
          url: "https://example.com/page",
          finalUrl: "https://other.example.org/landing",
          text: "Excerpt only",
          fullContent: "  ",
          warnings: ["Page may be incomplete"],
        }],
        errors: [],
      });
    });
    const modelAdapter = { completeSimple: vi.fn(async () => ({ content: [{ type: "text", text: "Transcribed excerpt" }] })) };

    const executors = createDefaultToolExecutors({
      modelAdapter,
      toolsConfig: { visitWebpage: { model: "anthropic:claude-haiku" } },
    });
    const result = await executors.visitWebpage("https://example.com/page");
    expect(result).toBe(
      "_Warning: Page may be incomplete_\n\n_Content was read from https://other.example.org/landing_\n\n" +
      "## Content from https://example.com/page\n\nTranscribed excerpt",
    );
    expect((modelAdapter.completeSimple.mock.calls[0] as any[])[1].messages[0].content).toBe("Excerpt only");
    expect(await isUrlTrustedInArc(TEST_ARC, "https://other.example.org/landing")).toBe(false);
  });

  it("visit_webpage does not report an equivalent final URL as a redirect", async () => {
    await trustUrl("https://example.com/");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      return Response.json({
        results: [{ url: "https://example.com", finalUrl: "https://EXAMPLE.com:443/", text: "Body" }],
        errors: [],
      });
    });
    const executors = createDefaultToolExecutors({});
    expect(await executors.visitWebpage("https://example.com")).toBe("## Content from https://example.com\n\nBody");
  });

  it("visit_webpage refuses URLs with embedded credentials", async () => {
    // Not trusted either: the refusal must come before the trust ledger sees the URL.
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const executors = createDefaultToolExecutors({});
    await expect(executors.visitWebpage("https://user:pw@example.com/page")).rejects.toThrow("embedded credentials");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("visit_webpage reports pages Radius could not read", async () => {
    await trustUrl("https://example.com/page");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      return Response.json({ results: [], errors: [{ url: "https://example.com/page", status: 403, message: "Forbidden" }] });
    });

    const executors = createDefaultToolExecutors({});
    await expect(executors.visitWebpage("https://example.com/page")).rejects.toThrow(
      "visit_webpage failed: could not read https://example.com/page: HTTP 403: Forbidden",
    );
  });

  it("visit_webpage auto-trusts redirect targets", async () => {
    await trustUrl("https://example.com/start?token=1");

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://example.com/start?token=1" && init?.method === "HEAD") {
        return new Response("", {
          status: 302,
          headers: { location: "https://cdn.example.com/final?page=1" },
        });
      }
      if (url === "https://cdn.example.com/final?page=1" && init?.method === "HEAD") {
        return new Response("", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (url === RADIUS_FETCH_URL) {
        return radiusFetchResponse("redirected page");
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const executors = createDefaultToolExecutors({});
    const result = await executors.visitWebpage("https://example.com/start?token=1");

    expect(result).toContain("redirected page");
    expect(await isUrlTrustedInArc(TEST_ARC, "https://cdn.example.com/final?other=1")).toBe(true);
  });

  it("visit_webpage downloads images and returns binary result", async () => {
    await trustUrl("https://example.com/img.png");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "image/png" } });
      }
      return new Response(Uint8Array.from([137, 80, 78, 71]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    });

    const executors = createDefaultToolExecutors({});
    const result = await executors.visitWebpage("https://example.com/img.png");
    expect(typeof result).toBe("object");
    expect((result as any).kind).toBe("image");
    expect((result as any).mimeType).toBe("image/png");
  });

  it("visit_webpage normalizes non-standard image/jpg to image/jpeg", async () => {
    await trustUrl("https://example.com/photo.jpg");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "image/jpg" } });
      }
      return new Response(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), {
        status: 200,
        headers: { "content-type": "image/jpg" },
      });
    });

    const executors = createDefaultToolExecutors({});
    const result = await executors.visitWebpage("https://example.com/photo.jpg");
    expect(typeof result).toBe("object");
    expect((result as any).kind).toBe("image");
    expect((result as any).mimeType).toBe("image/jpeg");
  });

  it("visit_webpage treats SVG as text content, not as image", async () => {
    await trustUrl("https://example.com/bird.svg");
    const svgContent = '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="50" cy="50" r="40"/></svg>';
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "image/svg+xml" } });
      }
      const url = String(input);
      if (url === RADIUS_FETCH_URL) {
        return radiusFetchResponse(svgContent);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const executors = createDefaultToolExecutors({});
    const result = await executors.visitWebpage("https://example.com/bird.svg");
    // SVG should be returned as text, not as an image object
    expect(typeof result).toBe("string");
    expect(result as string).toContain("circle");
  });

  it("visit_webpage falls through to text when image-like URL serves HTML", async () => {
    await trustUrl("https://commons.wikimedia.org/wiki/File:Filip-Turek.jpg");
    const htmlContent = "<html><body>File:Filip-Turek.jpg - Wikimedia Commons</body></html>";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        // HEAD may not reveal the true type (or may fail).
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      return radiusFetchResponse(htmlContent);
    });

    const executors = createDefaultToolExecutors({});
    const result = await executors.visitWebpage("https://commons.wikimedia.org/wiki/File:Filip-Turek.jpg");
    expect(typeof result).toBe("string");
    expect(result as string).toContain("Wikimedia Commons");
    expect(result as string).not.toContain("kind");
  });

  it("visit_webpage uses Radius text path for image-like URL when HEAD fails", async () => {
    await trustUrl("https://example.com/photo.jpg");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        throw new Error("HEAD not allowed");
      }
      // With HEAD failing, contentType is empty so no image branch.
      // The URL has no auth headers, so it falls through to Radius web_fetch.
      const url = typeof input === "string" ? input : input.toString();
      if (url === RADIUS_FETCH_URL) {
        return radiusFetchResponse("Rendered text for photo page");
      }
      return new Response("", { status: 404 });
    });

    const executors = createDefaultToolExecutors({});
    const result = await executors.visitWebpage("https://example.com/photo.jpg");
    expect(typeof result).toBe("string");
    expect(result as string).toContain("Rendered text for photo page");
  });

  it("visit_webpage rejects non-http URLs", async () => {
    const executors = createDefaultToolExecutors({});
    await expect(executors.visitWebpage("ftp://example.com/file")).rejects.toThrow("Invalid URL");
  });

  it("visit_webpage truncates long content", async () => {
    await trustUrl("https://example.com/");
    const longContent = "x".repeat(50000);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      return radiusFetchResponse(longContent);
    });

    const executors = createDefaultToolExecutors({ toolsConfig: { web: { maxWebContentLength: 1000 } } });
    const result = await executors.visitWebpage("https://example.com");
    expect(result).toContain("..._Content truncated_...");
    expect((result as string).length).toBeLessThan(5000);
  });

  it("visit_webpage returns empty response marker for empty body", async () => {
    await trustUrl("https://example.com/");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      return Response.json({ results: [{ url: "https://example.com/", text: "", fullContent: "" }], errors: [] });
    });

    const executors = createDefaultToolExecutors({});
    const result = await executors.visitWebpage("https://example.com");
    expect(result).toContain("(Empty response)");
  });

  it("visit_webpage rejects oversized images", async () => {
    await trustUrl("https://example.com/big.png");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "image/png" } });
      }
      return new Response(new Uint8Array(5000), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    });

    const executors = createDefaultToolExecutors({ toolsConfig: { web: { maxImageBytes: 1000 } } });
    await expect(executors.visitWebpage("https://example.com/big.png")).rejects.toThrow("Image too large");
  });
});

describe("core tool executors visit_webpage Radius retry support", () => {
  it("visit_webpage retries on Radius HTTP 429 and succeeds on second attempt", async () => {
    await trustUrl("https://example.com/page");
    radiusRetryConfig.delaysMs = [0, 0, 0];
    let attempt = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      if (url === RADIUS_FETCH_URL) {
        attempt++;
        if (attempt === 1) {
          const body = new ReadableStream({ cancel: () => { throw new Error("cancel failed"); } });
          return new Response(body, { status: 429 });
        }
        return radiusFetchResponse("# Retry success");
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const executors = createDefaultToolExecutors({});
    const result = await executors.visitWebpage("https://example.com/page");
    expect(result).toContain("Retry success");
    expect(attempt).toBe(2);
  });

  it("visit_webpage retries on Radius HTTP 503 and throws after exhausting retries", async () => {
    await trustUrl("https://example.com/page");
    radiusRetryConfig.delaysMs = [0, 0, 0];
    let attempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      attempts++;
      return new Response("Unavailable", { status: 503 });
    });

    const executors = createDefaultToolExecutors({});
    await expect(executors.visitWebpage("https://example.com/page")).rejects.toThrow(
      "visit_webpage failed: Radius HTTP 503: Unavailable",
    );
    expect(attempts).toBe(3);
  });
});

describe("core tool executors visit_webpage network error diagnostics", () => {
  it("visit_webpage surfaces cause from Node fetch TypeError", async () => {
    await trustUrl("https://brmlab.cz/test.png");
    const fetchError = new TypeError("fetch failed");
    (fetchError as any).cause = new Error("getaddrinfo ENOTFOUND brmlab.cz");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(fetchError);

    const executors = createDefaultToolExecutors({});
    // HEAD fails silently (caught), then the Radius POST also fails — diagnosticFetch surfaces the cause.
    await expect(executors.visitWebpage("https://brmlab.cz/test.png")).rejects.toThrow(
      /getaddrinfo ENOTFOUND/,
    );
  });

  it("visit_webpage surfaces connection refused errors", async () => {
    await trustUrl("https://localhost/page");
    const fetchError = new TypeError("fetch failed");
    (fetchError as any).cause = new Error("connect ECONNREFUSED 127.0.0.1:443");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(fetchError);

    const executors = createDefaultToolExecutors({});
    await expect(executors.visitWebpage("https://localhost/page")).rejects.toThrow(
      /ECONNREFUSED/,
    );
  });
});

describe("host-side fetches of internal addresses", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // The dispatcher needs undici's own fetch: Node's rejects one from another undici major.
  let undiciFetch: typeof fetch;
  beforeEach(async () => {
    undiciFetch = (await vi.importActual<{ fetch: typeof fetch }>("undici")).fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(undiciFetch);
  });

  /** An internal service; `requests` must stay empty. */
  async function withInternalServer(run: (port: number, requests: string[]) => Promise<void>): Promise<void> {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      response.writeHead(200, { "content-type": "image/png" }).end(png);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await run((server.address() as AddressInfo).port, requests);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  it.each(["127.0.0.1", "localhost", "[::ffff:127.0.0.1]"])("visit_webpage refuses %s without telling Radius", async (host) => {
    await withInternalServer(async (port, requests) => {
      const url = `http://${host}:${port}/cam.png`;
      await trustUrl(url);
      await expect(createDefaultToolExecutors().visitWebpage(url)).rejects.toThrow(/internal or blocked address/);
      expect(requests).toEqual([]);
      expect(vi.mocked(globalThis.fetch).mock.calls.map(([input]) => String(input))).toEqual([url]);
    });
  });

  it("visit_webpage refuses a redirect to an internal address", async () => {
    await withInternalServer(async (port, requests) => {
      await trustUrl("https://example.com/cam.png");
      vi.mocked(globalThis.fetch).mockImplementation(async (input, init) =>
        String(input) === "https://example.com/cam.png"
          ? new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${port}/cam.png` } })
          : await undiciFetch(input, init));
      await expect(createDefaultToolExecutors().visitWebpage("https://example.com/cam.png"))
        .rejects.toThrow(/internal or blocked address/);
      expect(requests).toEqual([]);
    });
  });

  it("generate_image refuses internal reference images", async () => {
    await withInternalServer(async (port, requests) => {
      const executors = createDefaultToolExecutors({
        toolsConfig: { imageGen: { model: "openrouter:google/gemini-3-pro-image-preview" } },
        authStorage: AuthStore.inMemory({ openrouter: { type: "api_key", key: "or-key" } }),
      });
      await expect(executors.generateImage({ prompt: "Edit", image_urls: [`http://localhost:${port}/cam.png`] }))
        .rejects.toThrow(/internal or blocked address/);
      expect(requests).toEqual([]);
    });
  });
});

describe("core tool executors visit_webpage newline cleanup", () => {
  it("visit_webpage collapses excessive newlines in fetched content", async () => {
    await trustUrl("https://example.com/page");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      return radiusFetchResponse("line1\n\n\n\n\nline2");
    });

    const executors = createDefaultToolExecutors({});
    const result = await executors.visitWebpage("https://example.com/page") as string;
    expect(result).toContain("line1\n\nline2");
    expect(result).not.toContain("\n\n\n");
  });
});

describe("core tool executors visit_webpage LLM transcription", () => {
  it("visit_webpage post-processes content through LLM when deepResearch.model is configured", async () => {
    await trustUrl("https://example.com/page");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      return radiusFetchResponse("Nav menu\n\nActual content\n\nCookie banner");
    });

    const modelAdapter = {
      completeSimple: vi.fn(async () => ({
        content: [{ type: "text", text: "Actual content" }],
      })),
    };

    const executors = createDefaultToolExecutorsRaw({
      modelAdapter: modelAdapter as any,
      authStorage: AuthStore.inMemory({ radius: { type: "api_key", key: "radius-key-123" } }),
      arc: "test-arc",
      toolsConfig: { visitWebpage: { model: "anthropic:claude-haiku" } },
    });

    const result = await executors.visitWebpage("https://example.com/page") as string;
    expect(result).toContain("## Content from https://example.com/page");
    expect(result).toContain("Actual content");
    expect(result).not.toContain("Nav menu");
    expect(result).not.toContain("Cookie banner");

    expect(modelAdapter.completeSimple).toHaveBeenCalledOnce();
    const [modelSpec, context, options] = modelAdapter.completeSimple.mock.calls[0] as any[];
    expect(modelSpec).toBe("anthropic:claude-haiku");
    expect(context.systemPrompt).toContain("web content transcriber");
    expect(context.systemPrompt).toContain("NEVER fabricate");
    expect(context.messages[0].content).toContain("Actual content");
    expect(options.callType).toBe(LLM_CALL_TYPE.VISIT_WEBPAGE);
  });

  it("visit_webpage appends query to system prompt when provided", async () => {
    await trustUrl("https://example.com/product");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      return radiusFetchResponse("Product page content");
    });

    const modelAdapter = {
      completeSimple: vi.fn(async () => ({
        content: [{ type: "text", text: "Price: 94 Kč" }],
      })),
    };

    const executors = createDefaultToolExecutorsRaw({
      modelAdapter: modelAdapter as any,
      authStorage: AuthStore.inMemory({ radius: { type: "api_key", key: "radius-key-123" } }),
      arc: "test-arc",
      toolsConfig: { visitWebpage: { model: "anthropic:claude-haiku" } },
    });

    const result = await executors.visitWebpage("https://example.com/product", "what is the price?") as string;
    expect(result).toContain("Price: 94 Kč");

    const [, context] = modelAdapter.completeSimple.mock.calls[0] as any[];
    expect(context.systemPrompt).toContain("what is the price?");
  });

  it("visit_webpage falls back to raw content when LLM transcription fails", async () => {
    await trustUrl("https://example.com/page");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      return radiusFetchResponse("Raw content here");
    });

    const modelAdapter = {
      completeSimple: vi.fn(async () => { throw new Error("LLM unavailable"); }),
    };

    const executors = createDefaultToolExecutorsRaw({
      modelAdapter: modelAdapter as any,
      authStorage: AuthStore.inMemory({ radius: { type: "api_key", key: "radius-key-123" } }),
      arc: "test-arc",
      toolsConfig: { visitWebpage: { model: "anthropic:claude-haiku" } },
    });

    const result = await executors.visitWebpage("https://example.com/page") as string;
    expect(result).toContain("Raw content here");
  });

  it("visit_webpage skips LLM transcription when deepResearch.model is not configured", async () => {
    await trustUrl("https://example.com/page");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/html" } });
      }
      return radiusFetchResponse("Raw content");
    });

    const modelAdapter = {
      completeSimple: vi.fn(async () => { throw new Error("should not be called"); }),
    };

    const executors = createDefaultToolExecutorsRaw({
      modelAdapter: modelAdapter as any,
      authStorage: AuthStore.inMemory({ radius: { type: "api_key", key: "radius-key-123" } }),
      arc: "test-arc",
    });

    const result = await executors.visitWebpage("https://example.com/page") as string;
    expect(result).toContain("Raw content");
    expect(modelAdapter.completeSimple).not.toHaveBeenCalled();
  });
});

describe("core tool executors visit_webpage local artifact support", () => {
  it("visit_webpage reads local text artifact directly from disk", async () => {
    const { artifactsPath } = await makeArtifactsDir();
    await writeFile(join(artifactsPath, "test.txt"), "local content here");

    const executors = createDefaultToolExecutors({
      toolsConfig: { artifacts: { path: artifactsPath, url: "https://artifacts.example.com/files" } },
    });

    const result = await executors.visitWebpage("https://artifacts.example.com/files/?test.txt");
    expect(result).toBe("local content here");
  });

  it("visit_webpage reads local image artifact directly from disk", async () => {
    const { artifactsPath } = await makeArtifactsDir();
    const pngHeader = Buffer.from([137, 80, 78, 71]);
    await writeFile(join(artifactsPath, "img.png"), pngHeader);

    const executors = createDefaultToolExecutors({
      toolsConfig: { artifacts: { path: artifactsPath, url: "https://artifacts.example.com/files" } },
    });

    const result = await executors.visitWebpage("https://artifacts.example.com/files/?img.png");
    expect(typeof result).toBe("object");
    expect((result as any).kind).toBe("image");
    expect((result as any).mimeType).toBe("image/png");
  });

  it("visit_webpage rejects path traversal in local artifact URLs", async () => {
    const { artifactsPath } = await makeArtifactsDir();

    const executors = createDefaultToolExecutors({
      toolsConfig: { artifacts: { path: artifactsPath, url: "https://artifacts.example.com/files" } },
    });

    await expect(
      executors.visitWebpage("https://artifacts.example.com/files/?../../../etc/passwd"),
    ).rejects.toThrow("Path traversal");
  });
});

describe("core tool executors visit_webpage exact http_headers support", () => {
  it("visit_webpage uses exact http_headers match for specific URL", async () => {
    const targetUrl = "https://secret.example.com/api/data";
    await trustUrl(targetUrl);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "text/plain" } });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url === targetUrl) {
        expect(headers["X-Secret-Key"]).toBe("exact-match-key");
        return new Response("secret data", { status: 200, headers: { "content-type": "text/plain" } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const executors = createDefaultToolExecutors({ secrets: {
        http_headers: {
          [targetUrl]: { "X-Secret-Key": "exact-match-key" },
        },
      },
    });

    const result = await executors.visitWebpage(targetUrl);
    expect(result).toContain("secret data");
  });

  it("visit_webpage truncates error pages from direct fetches", async () => {
    const targetUrl = "https://secret.example.com/api/data";
    await trustUrl(targetUrl);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("e".repeat(100_000), { status: 500 }));
    const executors = createDefaultToolExecutors({
      secrets: { http_headers: { [targetUrl]: { "X-Secret-Key": "k" } } },
    });
    const error = await executors.visitWebpage(targetUrl).then(() => undefined, (e: Error) => e);
    expect(error?.message).toContain("visit_webpage failed: HTTP 500: eee");
    expect(error!.message.length).toBeLessThan(3000);
  });

  it("visit_webpage matches exact http_headers regardless of URL fragment", async () => {
    const targetUrl = "https://secret.example.com/api/data";
    await trustUrl(targetUrl);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://radius.pi.dev/")) {
        throw new Error("private URL must not be sent to Radius");
      }
      expect((init?.headers as Record<string, string>)["X-Secret-Key"]).toBe("exact-match-key");
      return new Response("secret data", { status: 200, headers: { "content-type": "text/plain" } });
    });

    const executors = createDefaultToolExecutors({
      secrets: { http_headers: { [targetUrl]: { "X-Secret-Key": "exact-match-key" } } },
    });
    expect(await executors.visitWebpage(`${targetUrl}#section`)).toContain("secret data");
  });

  it("visit_webpage uses direct fetch when a redirect target matches exact http_headers", async () => {
    const sourceUrl = "https://short.example.com/docs";
    const targetUrl = "https://secret.example.com/api/data";
    await trustUrl(sourceUrl);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;

      if (url.startsWith("https://radius.pi.dev/")) {
        throw new Error("Radius web_fetch should not be used when redirect target requires auth headers");
      }

      if (url === sourceUrl && method === "HEAD") {
        return new Response("", { status: 302, headers: { location: targetUrl } });
      }
      if (url === targetUrl && method === "HEAD") {
        expect(headers["X-Secret-Key"]).toBe("redirect-key");
        return new Response("", { status: 200, headers: { "content-type": "text/plain" } });
      }
      if (url === sourceUrl && method === "GET") {
        return new Response("", { status: 302, headers: { location: targetUrl } });
      }
      if (url === targetUrl && method === "GET") {
        expect(headers["X-Secret-Key"]).toBe("redirect-key");
        return new Response("redirected secret data", { status: 200, headers: { "content-type": "text/plain" } });
      }

      throw new Error(`Unexpected URL: ${url} (${method})`);
    });

    const executors = createDefaultToolExecutors({ secrets: {
        http_headers: {
          [targetUrl]: { "X-Secret-Key": "redirect-key" },
        },
      },
    });

    const result = await executors.visitWebpage(sourceUrl);
    expect(result).toContain("redirected secret data");
  });
});

describe("core tool executors visit_webpage binary content support", () => {
  it("visit_webpage returns base64-encoded binary for non-text content types", async () => {
    await trustUrl("https://example.com/file.bin");
    const binaryData = Buffer.from([0x00, 0x01, 0x02, 0x03]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response("", { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
      return new Response(binaryData, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    });

    const executors = createDefaultToolExecutors({ secrets: { http_headers: { "https://example.com/file.bin": { Authorization: "Bearer x" } } },
    });

    const result = await executors.visitWebpage("https://example.com/file.bin") as string;
    expect(result).toContain("Binary content from");
    expect(result).toContain("application/octet-stream");
    expect(result).toContain("Base64");
  });
});


describe("core tool executors generate_image support", () => {
  it("generate_image calls OpenRouter, writes artifact image, and returns image payload", async () => {
    const { artifactsPath } = await makeArtifactsDir();

    let openRouterRequestBody: any = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);

      if (url === "https://assets.example/ref.png") {
        return new Response(Uint8Array.from([1, 2, 3]), {
          status: 200,
          headers: {
            "content-type": "image/png",
          },
        });
      }

      if (url === "https://openrouter.ai/api/v1/images") {
        openRouterRequestBody = JSON.parse(String(init?.body ?? "{}"));

        return new Response(
          JSON.stringify({
            data: [{ b64_json: "QUJD", media_type: "image/png" }],
            // usage.cost takes precedence over the legacy native_tokens_cost.
            usage: { prompt_tokens: 0, completion_tokens: 10, total_tokens: 10, cost: 0.04, native_tokens_cost: 0.5 },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
            },
          },
        );
      }

      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const executors = createDefaultToolExecutors({ toolsConfig: { artifacts: { path: artifactsPath, url: "https://example.com/artifacts" }, imageGen: { model: "openrouter:google/gemini-3-pro-image-preview" } },
      authStorage: AuthStore.inMemory({ openrouter: { type: "api_key", key: "or-key" } }),
    });

    const result = await withCostSpan("execute", { arc: TEST_ARC }, async (span) => {
      const output = await executors.generateImage({
        prompt: "Draw a tiny cat",
        image_urls: ["https://assets.example/ref.png"],
      });
      expect(span.allEntries()).toMatchObject([
        {
          callType: LLM_CALL_TYPE.GENERATE_IMAGE,
          model: "openrouter:google/gemini-3-pro-image-preview",
          usage: { output: 10, totalTokens: 10, cost: { total: 0.04 } },
        },
      ]);
      return output;
    });

    expect(result.summaryText).toContain("Generated image: https://example.com/artifacts/?");
    expect(result.images).toHaveLength(1);
    expect(result.images[0]).toMatchObject({
      data: "QUJD",
      mimeType: "image/png",
    });

    const artifactFilename = extractFilenameFromViewerUrl(result.images[0].artifactUrl);
    const savedImage = await readFile(join(artifactsPath, artifactFilename));
    expect(savedImage.equals(Buffer.from("ABC"))).toBe(true);

    expect(openRouterRequestBody.model).toBe("google/gemini-3-pro-image-preview");
    expect(openRouterRequestBody.prompt).toBe("Draw a tiny cat");
    expect(openRouterRequestBody.n).toBe(1);
    expect(openRouterRequestBody.messages).toBeUndefined();
    expect(openRouterRequestBody.input_references).toHaveLength(1);
    expect(openRouterRequestBody.input_references[0].type).toBe("image_url");
    expect(openRouterRequestBody.input_references[0].image_url.url).toMatch(/^data:image\/png;base64,/);
  });

  it("generate_image reads local artifact reference images from disk", async () => {
    const { artifactsPath } = await makeArtifactsDir();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await writeFile(join(artifactsPath, "ref.png"), png);

    const fetchedUrls: string[] = [];
    let openRouterRequestBody: any = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetchedUrls.push(url);

      if (url === "https://openrouter.ai/api/v1/images") {
        openRouterRequestBody = JSON.parse(String(init?.body ?? "{}"));

        return new Response(
          JSON.stringify({
            data: [{ b64_json: "QUJD", media_type: "image/png" }],
            usage: { prompt_tokens: 0, completion_tokens: 10, total_tokens: 10, cost: 0.04 },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
            },
          },
        );
      }

      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const executors = createDefaultToolExecutors({ toolsConfig: { artifacts: { path: artifactsPath, url: "https://example.com/artifacts" }, imageGen: { model: "openrouter:google/gemini-3-pro-image-preview" } },
      authStorage: AuthStore.inMemory({ openrouter: { type: "api_key", key: "or-key" } }),
    });

    await executors.generateImage({
      prompt: "Edit this reference",
      image_urls: ["https://example.com/artifacts/?ref.png", "https://example.com/artifacts/ref.png"],
    });

    expect(fetchedUrls).toEqual(["https://openrouter.ai/api/v1/images"]);
    const dataUrl = `data:image/png;base64,${png.toString("base64")}`;
    expect(openRouterRequestBody.input_references.map((reference: any) => reference.image_url.url)).toEqual([dataUrl, dataUrl]);
  });

  it("generate_image watermarks and re-encodes as JPEG before applying the size cap", async () => {
    const { dir, artifactsPath } = await makeArtifactsDir();
    const binDir = join(dir, "bin");
    const convertLogPath = join(dir, "convert-args.json");
    const convertPath = join(binDir, "convert");

    await mkdir(binDir, { recursive: true });
    await writeFile(
      convertPath,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const input = fs.readFileSync(0);
fs.writeFileSync(${JSON.stringify(convertLogPath)}, JSON.stringify({ args, inputLength: input.length }));
process.stdout.write("JPEG-WATERMARKED");
`,
    );
    await chmod(convertPath, 0o755);
    // Raw PNG exceeds the cap; only the converted JPEG fits.
    const rawPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)]);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url === "https://openrouter.ai/api/v1/images") {
        return new Response(
          JSON.stringify({
            data: [{ b64_json: rawPng.toString("base64"), media_type: "image/png" }],
            usage: { prompt_tokens: 0, completion_tokens: 10, total_tokens: 10, cost: 0.04 },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
            },
          },
        );
      }

      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const executors = createDefaultToolExecutors({ toolsConfig: { artifacts: { path: artifactsPath, url: "https://example.com/artifacts" }, imageGen: { model: "openrouter:google/gemini-3-pro-image-preview" }, web: { maxImageBytes: 50 } },
      authStorage: AuthStore.inMemory({ openrouter: { type: "api_key", key: "or-key" } }),
    });

    const previousPath = process.env.PATH;
    process.env.PATH = `${binDir}:${previousPath ?? ""}`;
    try {
      const result = await executors.generateImage({
        prompt: "Draw a tiny cat",
      });

      const artifactFilename = extractFilenameFromViewerUrl(result.images[0].artifactUrl);
      const convertLog = JSON.parse(await readFile(convertLogPath, "utf-8")) as { args: string[]; inputLength: number };

      expect(convertLog.inputLength).toBe(rawPng.length);
      expect(convertLog.args).toContain("🍌slop");
      expect(convertLog.args.at(-1)).toBe("jpg:-");
      expect(artifactFilename).toMatch(/\.jpg$/);
      expect((await readFile(join(artifactsPath, artifactFilename))).toString()).toBe("JPEG-WATERMARKED");
      expect(result.images[0]).toMatchObject({
        mimeType: "image/jpeg",
        data: Buffer.from("JPEG-WATERMARKED").toString("base64"),
      });
    } finally {
      process.env.PATH = previousPath;
    }
  });

  it("generate_image normalizes media_type and sniffs the format when it is absent", async () => {
    const { artifactsPath } = await makeArtifactsDir();
    const jpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString("base64");
    const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString("base64");
    let responseData: unknown[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://openrouter.ai/api/v1/images") {
        return new Response(JSON.stringify({ data: responseData }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const executors = createDefaultToolExecutors({ toolsConfig: { artifacts: { path: artifactsPath, url: "https://example.com/artifacts" }, imageGen: { model: "openrouter:openai/gpt-image-2.5-sunburst" } },
      authStorage: AuthStore.inMemory({ openrouter: { type: "api_key", key: "or-key" } }),
    });

    responseData = [
      { b64_json: jpegB64, media_type: "image/JPG" },
      { b64_json: jpegB64 },
      { b64_json: pngB64 },
    ];
    const result = await executors.generateImage({ prompt: "Draw a cat" });
    expect(result.images.map((image) => image.mimeType)).toEqual(["image/jpeg", "image/jpeg", "image/png"]);
    expect(result.images.map((image) => extractFilenameFromViewerUrl(image.artifactUrl).split(".").pop()))
      .toEqual(["jpg", "jpg", "png"]);

    responseData = [{ b64_json: Buffer.from("not an image").toString("base64") }];
    await expect(executors.generateImage({ prompt: "Draw a cat" })).rejects.toThrow(
      "Image generation returned an image of undeterminable format",
    );
  });

  it("generate_image fails fast when tools.image_gen.model is missing", async () => {
    const executors = createDefaultToolExecutors();

    await expect(
      executors.generateImage({
        prompt: "Draw a cat",
      }),
    ).rejects.toThrow("generate_image tool requires tools.imageGen.model configuration.");
  });

  it("generate_image uses the Radius image API for radius models", async () => {
    const { artifactsPath } = await makeArtifactsDir();
    let requestBody: any = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://assets.example/ref.png") {
        return new Response(Uint8Array.from([1, 2, 3]), { headers: { "content-type": "image/png" } });
      }
      expect(url).toBe("https://radius.pi.dev/v1/image");
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer radius-key-123");
      requestBody = JSON.parse(String(init?.body));
      return Response.json({
        output: [{ type: "text", text: "Here you go" }, { type: "image", data: "QUJD", mimeType: "image/png" }],
        usage: {
          input: 5, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
          cost: { input: 0.01, output: 0.03, cacheRead: 0, cacheWrite: 0, total: 0.04 },
        },
      });
    });
    const executors = createDefaultToolExecutors({
      toolsConfig: {
        artifacts: { path: artifactsPath, url: "https://example.com/artifacts" },
        imageGen: { model: "radius:gemini-nano-banana-3" },
      },
    });

    const result = await withCostSpan("execute", { arc: TEST_ARC }, async (span) => {
      const output = await executors.generateImage({ prompt: "Draw a cat", image_urls: ["https://assets.example/ref.png"] });
      expect(span.allEntries()).toMatchObject([
        { model: "radius:gemini-nano-banana-3", usage: { input: 5, output: 10, totalTokens: 15, cost: { total: 0.04 } } },
      ]);
      return output;
    });
    expect(result.images).toMatchObject([{ data: "QUJD", mimeType: "image/png" }]);
    expect(requestBody).toEqual({
      model: "gemini-nano-banana-3",
      context: { input: [{ type: "text", text: "Draw a cat" }, { type: "image", data: "AQID", mimeType: "image/png" }] },
    });
  });

  it("generate_image runs on the BYOK user's OpenRouter key instead of Radius", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://openrouter.ai/api/v1/images");
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer sk-user");
      expect(JSON.parse(String(init?.body)).model).toBe("google/gemini-nano-banana-3");
      return Response.json({ data: [] });
    });
    const executors = createDefaultToolExecutors({
      authStorage: AuthStore.inMemory({ radius: { type: "api_key", key: "operator" } }).withOpenRouterOverride("sk-user"),
      toolsConfig: { imageGen: { model: "radius:gemini-nano-banana-3" } },
    });
    await expect(executors.generateImage({ prompt: "x" })).rejects.toThrow("No images generated");
  });

  it("generate_image prices Radius usage from the catalog when no cost is reported", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      output: [], usage: { input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000, cost: {} },
    }));
    const executors = createDefaultToolExecutors({ toolsConfig: { imageGen: { model: "radius:gemini-nano-banana-3" } } });
    await withCostSpan("execute", { arc: TEST_ARC }, async (span) => {
      await expect(executors.generateImage({ prompt: "x" })).rejects.toThrow("No images generated");
      expect(span.allEntries()[0].usage.cost.total).toBeGreaterThan(0);
    });
  });

  it("generate_image reports Radius errors", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ error: { message: "blocked by safety filter", code: "refused" } }, { status: 400 }));
    const executors = createDefaultToolExecutors({ toolsConfig: { imageGen: { model: "radius:gemini-nano-banana-3" } } });
    await expect(executors.generateImage({ prompt: "x" }))
      .rejects.toThrow(/Image generation failed: Radius HTTP 400: .*blocked by safety filter/);
  });

  it("generate_image rejects unsupported model providers", async () => {
    const executors = createDefaultToolExecutors({
      toolsConfig: { imageGen: { model: "openai:gpt-image-1" } },
      authStorage: AuthStore.inMemory({ openai: { type: "api_key", key: "demo" } }),
    });

    await expect(
      executors.generateImage({
        prompt: "Draw a cat",
      }),
    ).rejects.toThrow("tools.imageGen.model must use the radius or openrouter provider, got: openai");
  });

  it("generate_image errors when OpenRouter returns no images", async () => {
    const { artifactsPath } = await makeArtifactsDir();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url === "https://openrouter.ai/api/v1/images") {
        return new Response(
          JSON.stringify({
            data: [],
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
            },
          },
        );
      }

      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const executors = createDefaultToolExecutors({ toolsConfig: { artifacts: { path: artifactsPath, url: "https://example.com/artifacts" }, imageGen: { model: "openrouter:google/gemini-3-pro-image-preview" } },
      authStorage: AuthStore.inMemory({ openrouter: { type: "api_key", key: "or-key" } }),
    });

    await expect(
      executors.generateImage({
        prompt: "Draw a cat",
      }),
    ).rejects.toThrow("Image generation failed: No images generated by model.");
  });
});

// ── Workspace skills ──────────────────────────────────────────────────────

import { loadWorkspaceSkills } from "../src/agent/skills/load-skills.js";
import { getArcWorkspacePath } from "../src/agent/gondolin/index.js";

describe("loadWorkspaceSkills", () => {
  it("returns empty result when skills directory does not exist", () => {
    const result = loadWorkspaceSkills("nonexistent-ws-skills-arc");
    expect(result).toEqual({ skills: [], diagnostics: [] });
  });

  it("loads valid workspace skills and rewrites filePath", () => {
    const arc = "ws-skills-load-arc";
    const workspacePath = getArcWorkspacePath(arc);
    const skillDir = join(workspacePath, "skills", "my-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: my-skill\ndescription: A test skill.\n---\nDo the thing.\n",
    );

    const { skills } = loadWorkspaceSkills(arc);
    expect(skills).toHaveLength(1);
    expect(skills[0].name).toBe("my-skill");
    expect(skills[0].description).toBe("A test skill.");
    expect(skills[0].filePath).toBe("/workspace/skills/my-skill/SKILL.md");
    expect(skills[0].content).toContain("Do the thing.");
  });

  it("returns empty result when skills directory exists but is empty", () => {
    const arc = "ws-skills-empty-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(join(workspacePath, "skills"), { recursive: true });

    const { skills, diagnostics } = loadWorkspaceSkills(arc);
    expect(skills).toEqual([]);
    expect(diagnostics).toEqual([]);
  });
});

// ── Memory update prompt ──────────────────────────────────────────────────

import { buildMemoryUpdatePrompt } from "../src/agent/session-followups.js";

describe("buildMemoryUpdatePrompt", () => {
  it("returns prompt with empty-file marker when MEMORY.md does not exist", () => {
    const prompt = buildMemoryUpdatePrompt("nonexistent-memory-arc");
    expect(prompt).toContain("(empty - not yet created)");
    expect(prompt).toContain("0/6000 chars");
    expect(prompt).toContain("<meta>");
    expect(prompt).toContain("</meta>");
  });

  it("includes file content and char count when MEMORY.md exists", () => {
    const arc = "memory-prompt-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(workspacePath, { recursive: true });
    writeFileSync(join(workspacePath, "MEMORY.md"), "Favorite color: blue");

    const prompt = buildMemoryUpdatePrompt(arc);
    expect(prompt).toContain("Favorite color: blue");
    expect(prompt).toContain("20/6000 chars");
    expect(prompt).not.toContain("nearly full");
  });

  it("includes capacity warning when over 80% full", () => {
    const arc = "memory-capacity-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(workspacePath, { recursive: true });
    const content = "x".repeat(5000);
    writeFileSync(join(workspacePath, "MEMORY.md"), content);

    const prompt = buildMemoryUpdatePrompt(arc);
    expect(prompt).toContain("5000/6000 chars");
    expect(prompt).toContain("nearly full");
  });

  it("respects custom charLimit from config", () => {
    const arc = "memory-limit-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(workspacePath, { recursive: true });
    writeFileSync(join(workspacePath, "MEMORY.md"), "x".repeat(500));

    const prompt = buildMemoryUpdatePrompt(arc, { charLimit: 600 });
    expect(prompt).toContain("500/600 chars");
    expect(prompt).toContain("nearly full"); // 500/600 > 80%
  });

  it("includes skill creation section when toolCallsCount >= threshold", () => {
    const arc = "memory-skills-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(workspacePath, { recursive: true });

    const prompt = buildMemoryUpdatePrompt(arc, undefined, { toolCallsCount: 5 });
    expect(prompt).toContain("Skill creation:");
    expect(prompt).toContain("5 tool calls");
    expect(prompt).toContain("manage-skills");
  });

  it("omits skill creation section when toolCallsCount < threshold", () => {
    const arc = "memory-no-skills-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(workspacePath, { recursive: true });

    const prompt = buildMemoryUpdatePrompt(arc, undefined, { toolCallsCount: 2 });
    expect(prompt).not.toContain("Skill creation:");
  });

  it("respects custom creationThreshold from skillsConfig", () => {
    const arc = "memory-custom-threshold-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(workspacePath, { recursive: true });

    // toolCallsCount=2 should trigger with threshold=2
    const prompt = buildMemoryUpdatePrompt(arc, undefined, {
      toolCallsCount: 2,
      skillsConfig: { creationThreshold: 2 },
    });
    expect(prompt).toContain("Skill creation:");
  });

  it("includes per-user memory when nick is provided", () => {
    const arc = "memory-user-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(join(workspacePath, "users"), { recursive: true });
    writeFileSync(join(workspacePath, "users", "alice.md"), "Prefers dark mode.");

    const prompt = buildMemoryUpdatePrompt(arc, undefined, undefined, "alice");
    expect(prompt).toContain('<user-memory nick="alice"');
    expect(prompt).toContain("Prefers dark mode.");
    expect(prompt).toContain("/workspace/users/alice.md");
  });

  it("routes topic facts to knowledge skills, and mentions the user file only when there is a user", () => {
    const withUser = buildMemoryUpdatePrompt("memory-routing-arc", undefined, undefined, "alice");
    expect(withUser).toContain("/workspace/skills/kb-<topic>/SKILL.md");
    expect(withUser).toContain("only to alice: /workspace/users/alice.md");

    const withoutUser = buildMemoryUpdatePrompt("memory-routing-arc");
    expect(withoutUser).toContain("/workspace/skills/kb-<topic>/SKILL.md");
    expect(withoutUser).not.toContain("/workspace/users/");
  });

  it("shows empty per-user memory placeholder when user file does not exist", () => {
    const arc = "memory-user-empty-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(workspacePath, { recursive: true });

    const prompt = buildMemoryUpdatePrompt(arc, undefined, undefined, "bob");
    expect(prompt).toContain('<user-memory nick="bob"');
    expect(prompt).toContain("(empty - not yet created)");
    expect(prompt).toContain("/workspace/users/bob.md");
  });

  it("warns when per-user memory nears its half-limit", () => {
    const arc = "memory-user-capacity-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(join(workspacePath, "users"), { recursive: true });
    writeFileSync(join(workspacePath, "users", "carol.md"), "x".repeat(170));

    const prompt = buildMemoryUpdatePrompt(arc, { charLimit: 400 }, undefined, "carol");
    expect(prompt).toContain("Per-user memory for carol (170/200 chars");
    expect(prompt).toContain("carol (170/200 chars - nearly full, make room before adding)");
  });

  it("points to the system prompt instead of re-pasting memory it shows verbatim", () => {
    const arc = "memory-shown-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(join(workspacePath, "users"), { recursive: true });
    writeFileSync(join(workspacePath, "MEMORY.md"), "Favorite color: blue");
    writeFileSync(join(workspacePath, "users", "dave.md"), "Prefers terse answers.");
    const shownSystemPrompt = [
      "persona",
      '<memory file="/workspace/MEMORY.md">\nFavorite color: blue\n</memory>',
      '<user-memory nick="dave" file="/workspace/users/dave.md">\nPrefers terse answers.\n</user-memory>',
    ].join("\n");

    const prompt = buildMemoryUpdatePrompt(arc, undefined, { shownSystemPrompt }, "dave");
    expect(prompt).toContain("(20/6000 chars): unchanged since session start - see the <memory> block in your system prompt.");
    expect(prompt).toContain("(22/3000 chars): unchanged since session start - see the <user-memory> block in your system prompt.");
    expect(prompt).not.toContain("Favorite color: blue");
    expect(prompt).not.toContain("Prefers terse answers.");

    // Edited since session start (by this session or a concurrent one): paste the current version.
    writeFileSync(join(workspacePath, "MEMORY.md"), "Favorite color: green");
    const edited = buildMemoryUpdatePrompt(arc, undefined, { shownSystemPrompt }, "dave");
    expect(edited).toContain("Favorite color: green");
    expect(edited).not.toContain("Prefers terse answers.");
  });

  it("omits per-user memory when nick is not provided", () => {
    const prompt = buildMemoryUpdatePrompt("nonexistent-memory-arc");
    expect(prompt).not.toContain("<user-memory");
    expect(prompt).not.toContain("/workspace/users/");
  });
});
