import { readFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { lookup } from "node:dns/promises";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runAgentLoop } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { AuthStore } from "../src/auth/auth-store.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PiAiModelAdapter } from "../src/models/pi-ai-model-adapter.js";
import {
  createBaselineAgentTools,
  createGenerateImageTool,
  createOracleTool,
  createDeepResearchTool,
  ORACLE_EXCLUDED_TOOLS,
  createRequestNetworkAccessTool,
  createVisitWebpageTool,
  createWebSearchTool,
} from "../src/agent/tools/baseline-tools.js";
import { createShareArtifactTool } from "../src/agent/tools/artifact.js";
import { createGondolinTools } from "../src/agent/tools/gondolin-tools.js";
import {
  checkpointGondolinArc,
  getArcWorkspacePath,
} from "../src/agent/gondolin/index.js";
import { getArcCheckpointPath } from "../src/agent/gondolin/fs.js";
import { createVmHttpHooks } from "../src/agent/gondolin/network.js";
import { resetGondolinVmCache } from "../src/agent/gondolin/vm.js";
import {
  NETWORK_TRUST_TTL_MS,
  canonicalizeNetworkTrustUrl,
  getArcNetworkTrustLedgerPath,
  isUrlTrustedInArc,
  recordNetworkTrustEvent,
} from "../src/agent/network-boundary.js";
import { NetworkBoundaryService } from "../src/agent/network-boundary-service.js";
import { buildArc } from "../src/rooms/message.js";

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: vi.fn(actual.lookup) };
});

const tempDirs: string[] = [];
const originalMuaddibHome = process.env.MUADDIB_HOME;

function createTools(options: Record<string, unknown>) {
  return createBaselineAgentTools({
    modelAdapter: new PiAiModelAdapter(),
    authStorage: AuthStore.inMemory(),
    arc: "test-arc",
    ...(options as any),
  }).tools;
}

async function trustUrl(url: string, arc = "test-arc", now = new Date()): Promise<void> {
  await recordNetworkTrustEvent(arc, {
    source: "approval",
    rawUrl: url,
  }, now);
}

beforeEach(async () => {
  const muaddibHome = await mkdtemp(join(tmpdir(), "muaddib-baseline-tools-"));
  tempDirs.push(muaddibHome);
  process.env.MUADDIB_HOME = muaddibHome;
});

afterEach(async () => {
  process.env.MUADDIB_HOME = originalMuaddibHome;
  resetGondolinVmCache();
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("baseline agent tools", () => {
  it("creates expected baseline tool names", () => {
    const tools = createTools({
      executors: {
        webSearch: async () => "",
        visitWebpage: async () => "",
        generateImage: async () => ({ summaryText: "", images: [] }),
        oracle: async () => "",
        deepResearch: async () => "",
      },
    });

    // Gondolin tools (read/write/edit/bash/share_artifact) are always included.
    expect(tools.map((tool) => tool.name)).toEqual([
      "web_search",
      "visit_webpage",
      "request_network_access",
      "generate_image",
      "oracle",
      "deep_research",
      "read",
      "write",
      "edit",
      "bash",
      "share_artifact",
      "session_query",
    ]);
  });

  it("omits request_network_access when a '.*' urlAllowRegexes rule applies to the arc", () => {
    const names = (toolsConfig: Record<string, unknown>) => createTools({
      serverTag: "libera",
      channelName: "#open",
      toolsConfig,
    }).map((tool) => tool.name);

    expect(names({ gondolin: { arcs: { "*": { urlAllowRegexes: [".*"] } } } }))
      .not.toContain("request_network_access");
    expect(names({ gondolin: { arcs: { "libera##open": { urlAllowRegexes: [".*"] } } } }))
      .not.toContain("request_network_access");
    expect(names({
      gondolin: {
        profiles: { open: { urlAllowRegexes: [".*"] } },
        arcs: { "libera##*": { use: ["open"] } },
      },
    })).not.toContain("request_network_access");
    // Rules are additive: a narrower arc rule does not cancel a global ".*".
    expect(names({
      gondolin: {
        arcs: {
          "*": { urlAllowRegexes: [".*"] },
          "libera##open": { urlAllowRegexes: ["^https://pypi\\.org/.*$"] },
        },
      },
    })).not.toContain("request_network_access");
    // Targeted rules or rules for other arcs keep the tool.
    expect(names({ gondolin: { arcs: { "*": { urlAllowRegexes: ["^https://pypi\\.org/.*$"] } } } }))
      .toContain("request_network_access");
    expect(names({ gondolin: { arcs: { "libera##other": { urlAllowRegexes: [".*"] } } } }))
      .toContain("request_network_access");
  });

  it("every tool has a colocated persistType matching Python parity", () => {
    const tools = createTools({
      executors: {
        webSearch: async () => "",
        visitWebpage: async () => "",
        generateImage: async () => ({ summaryText: "", images: [] }),
        oracle: async () => "",
        deepResearch: async () => "",
      },
    });

    // Every tool must have a persistType
    for (const tool of tools) {
      expect((tool as any).persistType, `${tool.name} missing persistType`).toBeDefined();
    }
  });

  it("web_search tool delegates to configured executor", async () => {
    const webSearch = vi.fn(async (query: string, _objective?: string) => `search:${query}`);
    const tool = createWebSearchTool({ webSearch });

    const result = await tool.execute("call-2", { query: "muaddib", objective: "Find the project homepage." }, undefined, undefined);

    expect(webSearch).toHaveBeenCalledWith("muaddib", "Find the project homepage.");
    expect(result.content[0]).toEqual({ type: "text", text: "search:muaddib" });
  });

  it("visit_webpage tool returns image content when executor returns image payload", async () => {
    const visitWebpage = vi.fn(async () => ({
      kind: "image" as const,
      data: "base64-image",
      mimeType: "image/png",
    }));
    const tool = createVisitWebpageTool({ visitWebpage });

    const result = await tool.execute("call-3", { url: "https://example.com/image.png" }, undefined, undefined);

    expect(visitWebpage).toHaveBeenCalledWith("https://example.com/image.png", undefined);
    expect(result.content[0]).toEqual({
      type: "image",
      data: "base64-image",
      mimeType: "image/png",
    });
  });

  it("request_network_access tool delegates to configured executor", async () => {
    const requestNetworkAccess = vi.fn(async (input: { url: string; reason?: string }) => `approved:${input.url}`);
    const tool = createRequestNetworkAccessTool({ requestNetworkAccess });

    const result = await tool.execute(
      "call-4",
      { url: "https://example.com/docs?page=1", reason: "Need documentation" },
      undefined,
      undefined,
    );

    expect(requestNetworkAccess).toHaveBeenCalledWith({
      url: "https://example.com/docs?page=1",
      reason: "Need documentation",
    });
    expect(result.content[0]).toEqual({ type: "text", text: "approved:https://example.com/docs?page=1" });
  });

  it("share_artifact tool delegates to configured executor with file_path", async () => {
    const shareArtifact = vi.fn(async (_input: { file_path: string }) => `Artifact shared: https://example.com/?report.csv`);
    const tool = createShareArtifactTool({ shareArtifact });

    const result = await tool.execute("call-5", { file_path: "/workspace/report.csv" }, undefined, undefined);

    expect(shareArtifact).toHaveBeenCalledWith({ file_path: "/workspace/report.csv" });
    expect(result.content[0]).toEqual({
      type: "text",
      text: "Artifact shared: https://example.com/?report.csv",
    });
  });

  it("generate_image tool delegates to configured executor and returns text + image blocks", async () => {
    const generateImage = vi.fn(async () => ({
      summaryText: "Generated image: https://example.com/artifacts/?img.png",
      images: [
        {
          data: "aW1n",
          mimeType: "image/png",
          artifactUrl: "https://example.com/artifacts/?img.png",
        },
      ],
    }));
    const tool = createGenerateImageTool({ generateImage }, "openrouter:google/gemini-2-flash-exp");

    const params = {
      prompt: "Draw a cat",
      image_urls: ["https://example.com/ref.png"],
    };

    const result = await tool.execute("call-7", params, undefined, undefined);

    expect(generateImage).toHaveBeenCalledWith(params);
    expect(result.content).toEqual([
      { type: "text", text: "Generated image: https://example.com/artifacts/?img.png" },
      { type: "image", data: "aW1n", mimeType: "image/png" },
    ]);
  });

  it("generate_image tool description includes configured model ID", () => {
    const tool = createGenerateImageTool({ generateImage: async () => ({ summaryText: "", images: [] }) }, "openrouter:google/gemini-2-flash-exp");
    expect(tool.description).toContain("openrouter:google/gemini-2-flash-exp");
  });

  it("generate_image tool description falls back gracefully when no model ID given", () => {
    const tool = createGenerateImageTool({ generateImage: async () => ({ summaryText: "", images: [] }) });
    expect(tool.description).not.toContain("tools.imageGen.model");
  });

  it("oracle tool delegates to configured executor", async () => {
    const oracle = vi.fn(async () => "Deep oracle answer");
    const tool = createOracleTool({ oracle });

    const params = {
      query: "How should I structure this migration?",
    };

    const result = await tool.execute("call-8", params, undefined, undefined);

    expect(oracle).toHaveBeenCalledWith(params);
    expect(result.content[0]).toEqual({ type: "text", text: "Deep oracle answer" });
  });

  it("oracle tool description mentions complex analysis and creative work", () => {
    const tool = createOracleTool({ oracle: async () => "" });
    expect(tool.description).toContain("complex analysis");
    expect(tool.description).toContain("creative work");
    expect(tool.description).toContain("very short one-line note");
  });

  it("oracle tool description includes configured model ID", () => {
    const tool = createOracleTool({ oracle: async () => "" }, "anthropic:claude-sonnet-4");
    expect(tool.description).toContain("anthropic:claude-sonnet-4");
  });

  it("oracle tool description omits model clause when no model ID given", () => {
    const tool = createOracleTool({ oracle: async () => "" });
    expect(tool.description).not.toContain("using");
    expect(tool.description).toMatch(/^Consult the oracle -/);
  });

  it("ORACLE_EXCLUDED_TOOLS prevents recursion and irrelevant nested tools", () => {
    expect(ORACLE_EXCLUDED_TOOLS).toContain("oracle");
    expect(ORACLE_EXCLUDED_TOOLS).toContain("deep_research");
    // Useful tools should NOT be excluded
    expect(ORACLE_EXCLUDED_TOOLS).not.toContain("web_search");
  });

  it("deep_research tool delegates to configured executor", async () => {
    const deepResearch = vi.fn(async () => "Research findings");
    const tool = createDeepResearchTool({ deepResearch });

    const params = {
      query: "What are the latest developments in quantum computing?",
    };

    const result = await tool.execute("call-9", params, undefined, undefined);

    expect(deepResearch).toHaveBeenCalledWith(params);
    expect(result.content[0]).toEqual({ type: "text", text: "Research findings" });
  });

  it("deep_research tool description mentions web tools and advisory nature", () => {
    const tool = createDeepResearchTool({ deepResearch: async () => "" });
    expect(tool.description).toContain("web_search");
    expect(tool.description).toContain("may require an additional validation");
  });

  it("deep_research tool description includes configured model ID", () => {
    const tool = createDeepResearchTool({ deepResearch: async () => "" }, "openrouter:google/gemini-3-flash");
    expect(tool.description).toContain("openrouter:google/gemini-3-flash");
  });

  it("deep_research tool description omits model clause when no model ID given", () => {
    const tool = createDeepResearchTool({ deepResearch: async () => "" });
    expect(tool.description).not.toContain("using");
    expect(tool.description).toMatch(/^Launch a web researcher\s+-/);
  });

});

// ── Gondolin tool set ──────────────────────────────────────────────────────

describe("baseline tools with Gondolin", () => {
  it("always includes read/write/edit/bash and share_artifact", () => {
    const { tools } = createBaselineAgentTools({
      modelAdapter: new PiAiModelAdapter(),
      arc: "test-arc",
    } as any);
    const names = tools.map((t) => t.name);
    expect(names).toContain("read");
    expect(names).toContain("write");
    expect(names).toContain("edit");
    expect(names).toContain("bash");
    expect(names).toContain("share_artifact");
    expect(names).not.toContain("execute_code");
  });

  it("includes all baseline tools alongside gondolin tools", () => {
    const { tools } = createBaselineAgentTools({
      modelAdapter: new PiAiModelAdapter(),
      arc: "test-arc",
    } as any);
    const names = tools.map((t) => t.name);
    expect(names).toContain("web_search");
    expect(names).toContain("visit_webpage");
    expect(names).toContain("request_network_access");
    expect(names).toContain("generate_image");
    expect(names).toContain("oracle");
  });

  it("rejects deprecated dnsMode=trusted", () => {
    expect(() => createBaselineAgentTools({
      modelAdapter: new PiAiModelAdapter(),
      arc: "test-arc",
      toolsConfig: { gondolin: { dnsMode: "trusted" } },
    } as any)).toThrow(/dnsMode.*trusted/i);
  });

  // A model batching a file-producing call with a quick file tool (as Haiku did with
  // write + share_artifact) must get them in order, not racing; slow tools stay parallel.
  it("runs a batch in order when it contains a racy file tool, otherwise in parallel", async () => {
    const { tools, dispose } = createBaselineAgentTools({
      modelAdapter: new PiAiModelAdapter(),
      arc: "test-arc",
    } as any);
    const log: string[] = [];
    const recordingTools = tools.map((tool) => ({
      ...tool,
      execute: async () => {
        log.push(`start:${tool.name}`);
        await new Promise((resolve) => setTimeout(resolve, tool.name === "bash" ? 20 : 0));
        log.push(`end:${tool.name}`);
        return { content: [{ type: "text" as const, text: "ok" }], details: {} };
      },
    }));

    async function runBatch(second: { name: string; args: JsonObject }): Promise<string[]> {
      log.length = 0;
      const responses = [
        fauxAssistantMessage([
          fauxToolCall("bash", { command: "produce file" }),
          fauxToolCall(second.name, second.args),
        ], { stopReason: "toolUse" }),
        fauxAssistantMessage("done"),
      ];
      const streamFn = () => {
        const stream = createAssistantMessageEventStream();
        const message = responses.shift()!;
        queueMicrotask(() => {
          stream.push({ type: "start", partial: message });
          stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
          stream.end(message);
        });
        return stream;
      };
      await runAgentLoop(
        [{ role: "user", content: "go", timestamp: 0 }],
        { messages: [], tools: recordingTools },
        { model: { provider: "faux", id: "faux", api: "faux" } as any, convertToLlm: (messages) => messages as any },
        async () => {},
        undefined,
        streamFn as any,
      );
      return [...log];
    }

    try {
      const racyBatches: Array<{ name: string; args: JsonObject }> = [
        { name: "read", args: { path: "/workspace/f" } },
        { name: "write", args: { path: "/workspace/f", content: "x" } },
        { name: "edit", args: { path: "/workspace/f", edits: [{ oldText: "a", newText: "b" }] } },
        { name: "share_artifact", args: { file_path: "/workspace/f" } },
      ];
      for (const second of racyBatches) {
        expect(await runBatch(second)).toEqual(["start:bash", "end:bash", `start:${second.name}`, `end:${second.name}`]);
      }
      expect(await runBatch({ name: "web_search", args: { query: "q" } })).toEqual([
        "start:bash", "start:web_search", "end:web_search", "end:bash",
      ]);
    } finally {
      await dispose?.();
    }
  });

  it("always returns dispose function", () => {
    const { dispose } = createBaselineAgentTools({
      modelAdapter: new PiAiModelAdapter(),
      arc: "test-arc",
    } as any);
    expect(typeof dispose).toBe("function");
  });
});

// ── buildArc (percent-encoding) ────────────────────────────────────────────

describe("buildArc", () => {
  it("passes through simple arc names unchanged", () => {
    expect(buildArc("irc-libera", "general")).toBe("irc-libera#general");
  });

  it("encodes slashes as %2F", () => {
    expect(buildArc("irc-libera", "foo/bar")).toBe("irc-libera#foo%2Fbar");
  });

  it("encodes percent signs as %25 before encoding slashes", () => {
    expect(buildArc("arc%2F", "x")).toBe("arc%252F#x");
  });

  it("handles multiple slashes and percents", () => {
    expect(buildArc("a/b%c", "d")).toBe("a%2Fb%25c#d");
  });

  it("different arcs produce different ids (no collisions)", () => {
    // "foo/bar#x" and "foo%2Fbar#x" must not collide
    expect(buildArc("foo/bar", "x")).not.toBe(buildArc("foo%2Fbar", "x"));
  });
});

// ── Gondolin checkpoint path ───────────────────────────────────────────────

describe("getArcCheckpointPath", () => {
  it("checkpoint path is under arcs/<arc>/ not workspaces/", () => {
    const checkpointPath = getArcCheckpointPath("test-arc");
    expect(checkpointPath).toContain("/arcs/test-arc/checkpoint.qcow2");
    expect(checkpointPath).not.toContain("/workspaces/");
  });

  it("checkpoint path ends with .qcow2", () => {
    expect(getArcCheckpointPath("test-arc")).toMatch(/\.qcow2$/);
  });

  it("checkpoint path is not inside the workspace directory", () => {
    const arc = "test-arc";
    const checkpointPath = getArcCheckpointPath(arc);
    const workspacePath = getArcWorkspacePath(arc);
    expect(checkpointPath.startsWith(workspacePath)).toBe(false);
  });

  it("checkpoint filename contains the arc id", () => {
    const arc = "test-arc";
    expect(getArcCheckpointPath(arc)).toContain(arc);
  });

  it("different arcs produce different checkpoint paths", () => {
    expect(getArcCheckpointPath("arc-one")).not.toBe(getArcCheckpointPath("arc-two"));
  });
});

// ── Shared network boundary module ────────────────────────────────────────

describe("network boundary shared module", () => {
  it("canonicalizes URLs per the design doc", () => {
    expect(canonicalizeNetworkTrustUrl("https://Example.com/foo?a=1#x")).toBe("https://example.com/foo");
    expect(canonicalizeNetworkTrustUrl("https://example.com/foo?a=2")).toBe("https://example.com/foo");
    expect(canonicalizeNetworkTrustUrl("https://example.com")).toBe("https://example.com/");
    expect(canonicalizeNetworkTrustUrl("https://example.com:443/docs")).toBe("https://example.com/docs");
    expect(canonicalizeNetworkTrustUrl("http://Example.com:8080")).toBe("http://example.com:8080/");
  });

  it("stores trust per arc and expires entries after 30 days", async () => {
    const now = new Date("2026-03-09T12:00:00.000Z");

    await recordNetworkTrustEvent("arc-one", {
      source: "approval",
      rawUrl: "https://example.com/path?token=x",
    }, now);

    expect(await isUrlTrustedInArc("arc-one", "https://example.com/path?other=1", now)).toBe(true);
    expect(await isUrlTrustedInArc("arc-two", "https://example.com/path", now)).toBe(false);
    expect(
      await isUrlTrustedInArc(
        "arc-one",
        "https://example.com/path",
        new Date(now.getTime() + NETWORK_TRUST_TTL_MS - 1_000),
      ),
    ).toBe(true);
    expect(
      await isUrlTrustedInArc(
        "arc-one",
        "https://example.com/path",
        new Date(now.getTime() + NETWORK_TRUST_TTL_MS + 1_000),
      ),
    ).toBe(false);

    const ledger = await readFile(getArcNetworkTrustLedgerPath("arc-one"), "utf-8");
    expect(ledger).toContain('"source":"approval"');
    expect(ledger).toContain('"canonicalUrl":"https://example.com/path"');
  });

  it("requestAccess auto-approves matching gondolin arc regexes", async () => {
    const service = new NetworkBoundaryService();

    const result = await service.requestAccess(
      {
        arc: "service-arc",
        serverTag: "slack:Corp",
        channelName: "#release",
        gondolinConfig: {
          arcs: {
            "slack:Corp##release": {
              urlAllowRegexes: ["^https://example\\.com/.*$"],
            },
          },
        },
      },
      {
        url: "https://Example.com/docs?page=1",
        reason: "Need docs",
      },
    );

    expect(result).toEqual({
      canonicalUrl: "https://example.com/docs",
      approved: true,
      autoApproved: true,
      message: "Network access auto-approved by config for https://example.com/docs.",
    });
    expect(await isUrlTrustedInArc("service-arc", "https://example.com/docs?section=2")).toBe(true);
  });
});

// ── Gondolin network filtering helpers ────────────────────────────────────

describe("createVmHttpHooks destination IP policy", () => {
  async function allowed(ip: string, blockedCidrs: string[] = []): Promise<boolean | undefined> {
    const { httpHooks } = await createVmHttpHooks({ arc: "sandbox-arc", blockedCidrs });
    return await httpHooks.isIpAllowed?.({
      hostname: "example.com", ip, family: ip.includes(":") ? 6 : 4, port: 80, protocol: "http",
    });
  }

  it.each([
    "127.0.1.1", "10.1.2.3", "172.20.0.1", "192.168.39.2", "100.64.74.79", "169.254.169.254", "0.0.0.0",
    "::", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1",
  ])("always blocks internal address %s", async (ip) => {
    expect(await allowed(ip)).toBe(false);
  });

  it("blocks configured blockedCidrs only, including their IPv4-mapped form", async () => {
    const blockedCidrs = ["203.0.113.0/24", "2001:db8:1::/48"];
    for (const ip of ["203.0.113.5", "::ffff:cb00:7105", "2001:db8:1:2::1"]) {
      expect(await allowed(ip, blockedCidrs)).toBe(false);
    }
    for (const ip of ["203.0.114.5", "2001:db8:2::1"]) {
      expect(await allowed(ip, blockedCidrs)).toBe(true);
    }
  });

  it.each(["192.168.1.0", "192.168.1.0/", "192.168.1.0/x", "192.168.1.0/33", "2001:db8::/129", "example.com/24"])(
    "rejects invalid blockedCidrs entry %s", async (cidr) => {
      await expect(allowed("8.8.8.8", [cidr])).rejects.toThrow(/Invalid agent\.tools\.gondolin\.blockedCidrs/);
    },
  );
});

// ── Gondolin session ref-counting ──────────────────────────────────────────

describe("createVmHttpHooks network trust policy", () => {
  it("allows only trusted canonical URLs for sandbox HTTP requests", async () => {
    const { httpHooks } = await createVmHttpHooks({
      arc: "sandbox-arc",
      blockedCidrs: [],
    });

    expect(
      await Promise.resolve(httpHooks.isRequestAllowed?.(new Request("https://example.com/path?x=1"))),
    ).toBe(false);

    await trustUrl("https://example.com/path?seed=1", "sandbox-arc");

    expect(
      await Promise.resolve(httpHooks.isRequestAllowed?.(new Request("https://example.com/path?x=2", {
        method: "POST",
        headers: { "content-type": "application/json" },
      }))),
    ).toBe(true);
  });

  it("auto-approves sandbox HTTP requests matching configured regexes", async () => {
    const { httpHooks } = await createVmHttpHooks({
      arc: "sandbox-allow-arc",
      blockedCidrs: [],
      autoApproveRegexes: [/^https:\/\/example\.com\/allowed$/u],
    });

    expect(
      await Promise.resolve(httpHooks.isRequestAllowed?.(new Request("https://Example.com/allowed?token=1"))),
    ).toBe(true);
    expect(await isUrlTrustedInArc("sandbox-allow-arc", "https://example.com/allowed?x=2")).toBe(true);
  });

  // Gondolin's own check resolves the name separately and passes if any address is
  // allowed, so a host with a public and a loopback record gets as far as this fetch.
  it("refuses internal addresses in the host fetch itself", async () => {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.end("internal");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { fetch: vmFetch } = await createVmHttpHooks({ arc: "sandbox-arc", blockedCidrs: [] });
      await expect(vmFetch(`http://localhost:${(server.address() as AddressInfo).port}/`))
        .rejects.toMatchObject({ cause: { name: "BlockedAddressError" } });
      expect(requests).toBe(0);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("connects only to the allowed addresses of a host that also has internal ones", async () => {
    const allowed = { address: "192.0.2.1", family: 4 };
    const internal = { address: "127.0.0.1", family: 4 };
    const offered: unknown[] = [];
    // Records what the socket would connect to, then gives up.
    vi.spyOn(net, "connect").mockImplementation(((options: net.TcpNetConnectOpts) => {
      const socket = new net.Socket();
      options.lookup!("mixed.test", { all: true }, (_error, addresses) => {
        options.lookup!("mixed.test", {}, (_singleError, address) => {
          offered.push(addresses, address);
          socket.destroy(new Error("not connecting"));
        });
      });
      return socket;
    }) as typeof net.connect);

    const { fetch: vmFetch } = await createVmHttpHooks({ arc: "sandbox-arc", blockedCidrs: [] });
    for (const answer of [[allowed, internal], [internal, allowed]]) {
      vi.mocked(lookup).mockResolvedValue(answer as never);
      offered.length = 0;
      await expect(vmFetch("http://mixed.test/")).rejects.toMatchObject({ cause: { message: "not connecting" } });
      expect(offered).toEqual([[allowed], allowed.address]);
    }
    vi.mocked(lookup).mockReset();
  });

  it("buffers streaming request bodies before host fetch", async () => {
    const upstreamFetch = vi.fn(async (_input: unknown, _init?: unknown) => new Response("ok"));
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("call=plugin_"));
        controller.enqueue(new TextEncoder().encode("davcal"));
        controller.close();
      },
    });

    const { fetch: trustAwareFetch } = await createVmHttpHooks({
      arc: "streaming-post-arc",
      blockedCidrs: [],
      fetchImpl: upstreamFetch as any,
    });

    const response = await trustAwareFetch("https://example.com/post", {
      method: "POST",
      headers: { expect: "100-continue", "content-length": "18" },
      body,
      duplex: "half",
    } as any);

    expect(await response.text()).toBe("ok");
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
    const forwardedInit = upstreamFetch.mock.calls[0]?.[1] as { body?: BodyInit; headers?: Record<string, string> };
    expect(forwardedInit.body).not.toBe(body);
    expect(await new Response(forwardedInit.body).text()).toBe("call=plugin_davcal");
    expect(forwardedInit.headers).not.toHaveProperty("expect");
    expect(forwardedInit.headers).not.toHaveProperty("content-length");
  });

  it("logs host fetch failures with sanitized URL and error cause", async () => {
    const cause = Object.assign(new Error("invalid content-length header"), {
      code: "UND_ERR_INVALID_ARG",
      name: "InvalidArgumentError",
    });
    const fetchError = new TypeError("fetch failed", { cause });
    const upstreamFetch = vi.fn(async () => {
      throw fetchError;
    });
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const { fetch: trustAwareFetch } = await createVmHttpHooks({
      arc: "failing-post-arc",
      blockedCidrs: [],
      fetchImpl: upstreamFetch as any,
      logger,
    });

    await expect(trustAwareFetch("https://user:pass@example.com/post?token=secret#frag", {
      method: "POST",
      headers: {
        authorization: "Bearer secret-token",
        "content-length": "1",
      },
      body: "x",
    } as any)).rejects.toThrow("fetch failed");

    expect(logger.warn).toHaveBeenCalledWith(
      "Gondolin host fetch failed POST https://example.com/post",
      fetchError,
      cause,
    );
    const message = logger.warn.mock.calls[0]?.[0] as string;
    expect(message).not.toContain("secret");
    expect(message).not.toContain("user:pass");
  });

  it("auto-trusts redirect targets for sandbox direct network", async () => {
    await trustUrl("https://source.example.com/start?token=1", "redirect-arc");

    const upstreamFetch = vi.fn(async () => new Response("", {
      status: 302,
      headers: {
        location: "https://cdn.example.com/final?download=1",
      },
    }));

    const { fetch: trustAwareFetch, httpHooks } = await createVmHttpHooks({
      arc: "redirect-arc",
      blockedCidrs: [],
      fetchImpl: upstreamFetch as any,
    });

    await trustAwareFetch("https://source.example.com/start?token=1", {
      method: "GET",
      redirect: "manual",
    });

    expect(await isUrlTrustedInArc("redirect-arc", "https://cdn.example.com/final?other=1")).toBe(true);
    expect(
      await Promise.resolve(httpHooks.isRequestAllowed?.(new Request("https://cdn.example.com/final?other=2"))),
    ).toBe(true);
  });
});

describe("gondolin session ref-counting", () => {
  const gondolinConfig = {};

  beforeEach(() => {
    resetGondolinVmCache();
  });

  it("defers checkpoint while a second session is still active", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    createGondolinTools({ arc: "test-arc", config: gondolinConfig, logger });
    createGondolinTools({ arc: "test-arc", config: gondolinConfig, logger });

    // First session ends — one still active, should defer
    await checkpointGondolinArc("test-arc", logger);

    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining("1 session(s) still active"),
    );
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("checkpointed"));
  });

  it("proceeds to checkpoint when the last session ends (no VM in cache = no-op)", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    createGondolinTools({ arc: "test-arc", config: gondolinConfig, logger });

    // Only session ends — should not defer (no VM cached, so returns early after counter hits 0)
    await checkpointGondolinArc("test-arc", logger);

    expect(logger.debug).not.toHaveBeenCalledWith(
      expect.stringContaining("still active"),
    );
  });

  it("counts sessions per arc independently", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    createGondolinTools({ arc: "arc-one", config: gondolinConfig, logger });
    createGondolinTools({ arc: "arc-two", config: gondolinConfig, logger });

    // arc-one's only session ends — should not defer for arc-one
    await checkpointGondolinArc("arc-one", logger);
    expect(logger.debug).not.toHaveBeenCalledWith(expect.stringContaining("still active"));

    // arc-two's only session ends — should also not defer
    await checkpointGondolinArc("arc-two", logger);
    expect(logger.debug).not.toHaveBeenCalledWith(expect.stringContaining("still active"));
  });

  // ── Concurrent independent sessions create and balance Gondolin refcounts ──

  it("independent sessions for the same arc both increment, both checkpoints needed", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    // First session opens Gondolin (refcount = 1)
    createGondolinTools({ arc: "test-arc", config: gondolinConfig, logger });
    // A second independent session opens Gondolin for the same arc (refcount = 2)
    createGondolinTools({ arc: "test-arc", config: gondolinConfig, logger });

    // First session finishes and calls checkpointGondolinArc — should defer (second still active)
    await checkpointGondolinArc("test-arc", logger);
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining("1 session(s) still active"),
    );

    // Second session finishes and calls checkpointGondolinArc — refcount hits 0, checkpoint triggered
    await checkpointGondolinArc("test-arc", logger);
    // No deferred log for the second call (no more active sessions)
    const deferCalls = (logger.debug as ReturnType<typeof vi.fn>).mock.calls.filter(
      (args: unknown[]) => typeof args[0] === "string" && args[0].includes("still active"),
    );
    expect(deferCalls).toHaveLength(1); // Only the first oracle call deferred
  });

  // ── Issue #2: extra checkpoint call (e.g. error path) warns, doesn't corrupt state ──

  it("extra checkpointGondolinArc call (more than createGondolinTools) warns and is a no-op", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    createGondolinTools({ arc: "test-arc", config: gondolinConfig, logger });

    // Normal checkpoint call — balances the one createGondolinTools above
    await checkpointGondolinArc("test-arc", logger);

    // Extra call (simulates a finally block running after a prior success-path checkpoint)
    await checkpointGondolinArc("test-arc", logger);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("checkpointGondolinArc called with no active sessions"),
    );
    // Should not throw and should not attempt to checkpoint again
    expect(logger.error).not.toHaveBeenCalled();
  });
});
