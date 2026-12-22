import { mkdir, mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { AuthStore } from "../src/auth/auth-store.js";
import { withCostSpan } from "../src/cost/cost-span.js";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── streamSimple mock ────────────────────────────────────────────────────
// Capture every Context that hits the provider so we can assert the cached
// prefix (systemPrompt + tools + messages) is byte-identical between the
// original session's last request and session_query's follow-up request.

interface CapturedContext {
  systemPrompt?: string;
  /** System blocks of the Anthropic request after muaddib's onPayload cache tiering. */
  anthropicSystem: unknown;
  roles: string[];
  messages: unknown[];
  tools: unknown[];
}

// Vitest evaluates vi.mock factories in a separate module-graph context, so
// test-body closures over a plain `const captured = []` aren't always the
// same reference as what the mock factory sees.  Park the capture array on
// `globalThis` so both contexts share identity.
const globalAny = globalThis as unknown as { __sessionQueryCaptured?: CapturedContext[] };
if (!globalAny.__sessionQueryCaptured) {
  globalAny.__sessionQueryCaptured = [];
}
const captured: CapturedContext[] = globalAny.__sessionQueryCaptured;

vi.mock("../src/models/pi-ai-models.js", async () => {
  const actual = await vi.importActual<typeof import("@earendil-works/pi-ai")>("@earendil-works/pi-ai");
  const { buildPiAiModelsMock } = await import("./pi-ai-models-mock.js");
  const streamSimple = (
    _model: unknown,
    context: { messages: Array<{ role: string }> },
    options?: { onPayload?: (payload: unknown, model: unknown) => unknown },
  ) => {
    const g = globalThis as unknown as { __sessionQueryCaptured?: CapturedContext[] };
    if (!g.__sessionQueryCaptured) {
      g.__sessionQueryCaptured = [];
    }
    // Tools carry non-cloneable `execute` functions.  Snapshot only the
    // serialized shape — which is what the provider actually receives.
    // The provider receives a normalized transcript: the prompt and tools are
    // replayed from its system messages.
    const snapshotTools = actual.getCurrentTools(context.messages as any).map((t: any) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
    const systemPrompt = actual.getCurrentSystemPrompt(context.messages as any);
    // pi-ai's anthropic-messages request shape for the system prompt.
    const payload = { system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }] };
    options?.onPayload?.(payload, { api: "anthropic-messages" });
    g.__sessionQueryCaptured.push({
      systemPrompt,
      anthropicSystem: JSON.parse(JSON.stringify(payload.system)),
      roles: context.messages.map((m) => m.role),
      messages: JSON.parse(JSON.stringify(context.messages.filter((m) => m.role !== "system"))),
      tools: JSON.parse(JSON.stringify(snapshotTools)),
    });
    const stream = actual.createAssistantMessageEventStream();
    const message = actual.fauxAssistantMessage("canned faux reply", { stopReason: "stop" });
    queueMicrotask(() => {
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
    });
    return stream;
  };
  return buildPiAiModelsMock({ streamSimple });
});

import { PiAiModelAdapter } from "../src/models/pi-ai-model-adapter.js";
import {
  createSessionQueryTool,
  findSessionFileById,
} from "../src/agent/tools/session-query.js";
import {
  MUADDIB_SYSTEM_PROMPT_CUSTOM_TYPE,
  MUADDIB_TOOL_SCHEMAS_CUSTOM_TYPE,
  createAgentSessionForInvocation,
} from "../src/agent/session-factory.js";
import type { MuaddibTool } from "../src/agent/tools/types.js";

let muaddibHome: string;
const originalMuaddibHome = process.env.MUADDIB_HOME;

beforeEach(async () => {
  muaddibHome = await mkdtemp(join(tmpdir(), "muaddib-session-query-"));
  process.env.MUADDIB_HOME = muaddibHome;
  captured.length = 0;
});

afterEach(async () => {
  process.env.MUADDIB_HOME = originalMuaddibHome;
  await rm(muaddibHome, { recursive: true, force: true });
});

async function writeMinimalRecord(arc: string, slug: string): Promise<string> {
  const dir = join(muaddibHome, "arcs", arc, "session-records", `session-${slug}`);
  await mkdir(dir, { recursive: true });
  const path = join(dir, ".session-record.jsonl");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, "{}\n");
  return path;
}

async function writeMinimalOracleRecord(arc: string, rootSlug: string, oracleId: string): Promise<string> {
  const dir = join(muaddibHome, "arcs", arc, "session-records", `session-${rootSlug}`);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${oracleId}.session-record.jsonl`);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, "{}\n");
  return path;
}

describe("findSessionFileById", () => {
  it("returns null when the arc has no session records", () => {
    expect(findSessionFileById("abc12345", "libera##test")).toBeNull();
  });

  it("returns null when no matching session slug is stored", async () => {
    await writeMinimalRecord("libera##test", "deadbeef");
    expect(findSessionFileById("missing1", "libera##test")).toBeNull();
  });

  it("finds a session by its short slug", async () => {
    const expected = await writeMinimalRecord("libera##test", "abc12345");
    expect(findSessionFileById("abc12345", "libera##test")).toBe(expected);
  });

  it("accepts the slug with or without the `session-` prefix", async () => {
    const expected = await writeMinimalRecord("libera##test", "abc12345");
    expect(findSessionFileById("session-abc12345", "libera##test")).toBe(expected);
  });

  it("finds a nested oracle transcript by parent-qualified id", async () => {
    const expected = await writeMinimalOracleRecord("libera##test", "abc12345", "oracle-deadbeef");
    expect(findSessionFileById("session-abc12345/oracle-deadbeef", "libera##test")).toBe(expected);
    expect(findSessionFileById("session-abc12345/oracle-deadbeef.session-record.jsonl", "libera##test")).toBeNull();
    expect(findSessionFileById("oracle-deadbeef", "libera##test")).toBeNull();
  });

  it("accepts a full VM oracle id path", async () => {
    const expected = await writeMinimalOracleRecord("libera##test", "abc12345", "oracle-cafebabe");
    expect(findSessionFileById("/workspace/.sessions/session-abc12345/oracle-cafebabe", "libera##test")).toBe(expected);
  });

  it("accepts a full VM session dir path with trailing slash", async () => {
    const expected = await writeMinimalRecord("libera##test", "abc12345");
    expect(findSessionFileById("/workspace/.sessions/session-abc12345/", "libera##test")).toBe(expected);
    // The VM sessions path only counts as a prefix, not mid-string.
    expect(findSessionFileById("foo/workspace/.sessions/session-abc12345", "libera##test")).toBeNull();
  });

  it("does not find sessions of other arcs, e.g. someone's DM", async () => {
    await writeMinimalRecord("libera#somebody", "d0000001");
    await writeMinimalOracleRecord("libera#somebody", "d0000001", "oracle-deadbeef");
    expect(findSessionFileById("d0000001", "libera##test")).toBeNull();
    expect(findSessionFileById("session-d0000001/oracle-deadbeef", "libera##test")).toBeNull();
  });

  it("trims whitespace and rejects empty ids", () => {
    expect(findSessionFileById("   ", "libera##test")).toBeNull();
  });
});

describe("session_query prompt-cache prefix guarantee", () => {
  it("sends a follow-up whose systemPrompt + tools + stored messages are byte-identical to what the original session ended with", () => withCostSpan("execute", {}, async () => {
    const arc = "testsrv##chan";
    const slug = "abcabc12";
    const dir = join(muaddibHome, "arcs", arc, "session-records", `session-${slug}`);
    await mkdir(dir, { recursive: true });
    const sessionFile = join(dir, ".session-record.jsonl");

    const authStorage = AuthStore.inMemory({
      anthropic: { type: "api_key", key: "unit-test" },
    });
    const modelAdapter = new PiAiModelAdapter({ authStorage });

    // Two tools with real TypeBox schemas — exactly how the baseline builds them.
    const searchTool: MuaddibTool = {
      name: "web_search",
      label: "Web Search",
      description: "Search the web.",
      parameters: Type.Object({
        query: Type.String({ description: "query" }),
      }),
      persistType: "summary",
      execute: async () => ({ content: [{ type: "text", text: "n/a" }], details: {} }),
    };
    const readTool: MuaddibTool = {
      name: "read",
      label: "Read",
      description: "Read a workspace file.",
      parameters: Type.Object({
        path: Type.String({ description: "path" }),
      }),
      persistType: "none",
      execute: async () => ({ content: [{ type: "text", text: "n/a" }], details: {} }),
    };
    const originalSystemPrompt = {
      mode: "You are Muaddib, ruler of Arrakis.",
      arc: "Current arc: testsrv##chan.",
      run: "Stay on mission. Current time: 2026-11-04 12:00 UTC.",
    };

    // ── Phase 1: run the original session through a real createAgentSessionForInvocation ──
    const origCtx = await createAgentSessionForInvocation({
      model: "anthropic:claude-sonnet-4-6",
      systemPrompt: originalSystemPrompt,
      tools: [searchTool, readTool],
      authStorage,
      modelAdapter,
      sessionFile,
    });
    await origCtx.ensureProviderKey("anthropic");
    await origCtx.session.prompt("what is the state of Arrakis?");
    await origCtx.session.dispose();

    expect(captured).toHaveLength(1);
    const originalReq = captured[0]!;

    // Sanity: the mocked provider saw the real systemPrompt + tools + one user message.
    expect(originalReq.systemPrompt).toBe(
      "You are Muaddib, ruler of Arrakis.\n\nCurrent arc: testsrv##chan.\n\nStay on mission. Current time: 2026-11-04 12:00 UTC.",
    );
    expect(originalReq.anthropicSystem).toHaveLength(3);
    expect((originalReq.tools as any[]).map((t) => t.name)).toEqual(["web_search", "read"]);
    expect(originalReq.messages).toHaveLength(1);
    expect((originalReq.messages[0] as any).role).toBe("user");

    // Session record on disk must include the persisted prompt and tool schemas.
    const recordText = await readFile(sessionFile, "utf8");
    expect(recordText).toContain(MUADDIB_SYSTEM_PROMPT_CUSTOM_TYPE);
    expect(recordText).toContain(MUADDIB_TOOL_SCHEMAS_CUSTOM_TYPE);

    // Snapshot the session's recorded messages at end-of-phase-1 — this is
    // the frozen prefix that the follow-up must replay verbatim.  (If we read
    // these *after* session_query runs, they would also include session_query's
    // own user+assistant entries.)
    const persistedAtEndOfPhase1 = SessionManager.open(sessionFile)
      .getBranch()
      .filter((entry) => entry.type === "message" && entry.message.role !== "system")
      .map((entry: any) => entry.message);
    expect(persistedAtEndOfPhase1).toHaveLength(2);

    // ── Phase 2: resume via session_query ─────────────────────────────────
    const tool = createSessionQueryTool({
      authStorage,
      modelAdapter,
      arc,
    });
    await tool.execute!("tc-1", { sessionId: slug, question: "recap please" });
    expect(captured).toHaveLength(2);
    const followUpReq = captured[1]!;

    // ── Byte-identical prefix assertion ───────────────────────────────────
    // For the provider's prompt cache to hit, the serialized request must share
    // a common prefix with the original. That prefix is: systemPrompt + tools +
    // every message from the original session (in order). The follow-up adds a
    // new user turn after that prefix — and nothing new before it.
    const normalizeTools = (tools: unknown[]): unknown[] =>
      tools.map((t: any) => ({ name: t.name, description: t.description, parameters: t.parameters }));

    expect(followUpReq.systemPrompt).toBe(originalReq.systemPrompt);
    // Including the cache-tier split of the system prompt.
    expect(followUpReq.anthropicSystem).toEqual(originalReq.anthropicSystem);
    // A single leading system message: no mid-conversation prompt patches
    // that would diverge from the original request's prefix.
    for (const req of [originalReq, followUpReq]) {
      expect(req.roles[0]).toBe("system");
      expect(req.roles.filter((role) => role === "system")).toHaveLength(1);
    }
    expect(normalizeTools(followUpReq.tools)).toEqual(normalizeTools(originalReq.tools));

    // The follow-up's messages are exactly the session's end-of-phase-1 state
    // (the user + assistant pair that closed the original session) followed by
    // exactly one new user turn (the question envelope).
    expect(followUpReq.messages).toHaveLength(persistedAtEndOfPhase1.length + 1);
    const followUpPrefix = followUpReq.messages.slice(0, persistedAtEndOfPhase1.length);
    expect(JSON.stringify(followUpPrefix)).toBe(JSON.stringify(persistedAtEndOfPhase1));

    // Full byte-level prefix sanity: serialize the cacheable portion of each
    // request identically and require the follow-up to start with exactly the
    // original's bytes.
    // Final byte-level check on the cacheable prefix of the two requests.
    // Prefix = systemPrompt + tools + all messages recorded at end-of-phase-1.
    // (`originalReq.messages` shows only the user turn because the assistant
    // reply was the *response* to that call, not part of its input. So we
    // compare against the session record's end state instead.)
    const cacheablePrefix = (systemPrompt: string | undefined, tools: unknown[], messages: unknown[]): string =>
      JSON.stringify({ systemPrompt, tools: normalizeTools(tools), messages });
    const originalEnd = cacheablePrefix(
      originalReq.systemPrompt,
      originalReq.tools,
      persistedAtEndOfPhase1,
    );
    const followUpStart = cacheablePrefix(
      followUpReq.systemPrompt,
      followUpReq.tools,
      followUpReq.messages.slice(0, persistedAtEndOfPhase1.length),
    );
    expect(followUpStart).toBe(originalEnd);
  }));
  it("resumes a pre-0.86 session record (no system message entries) with the stored prompt and tools", async () => {
    // Session records written before pi 0.86 carry the prompt and tools only
    // in muaddib's custom entries; the transcript has no system messages.
    const arc = "testsrv##chan";
    const slug = "01d5e551";
    const dir = join(muaddibHome, "arcs", arc, "session-records", `session-${slug}`);
    await mkdir(dir, { recursive: true });
    const sessionFile = join(dir, ".session-record.jsonl");
    const storedPrompt = "You are Muaddib (legacy session).";
    const toolSchema = {
      name: "web_search",
      description: "Search the web.",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    };
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const legacyMessages = [
      { role: "user", content: [{ type: "text", text: "what is the spice?" }], timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "It must flow." }], api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-6", usage, stopReason: "stop", timestamp: 2 },
    ];
    const entries: Record<string, unknown>[] = [
      { type: "session", version: 3, id: "legacy-session", timestamp: new Date(0).toISOString(), cwd: "/srv" },
      { type: "custom", customType: MUADDIB_SYSTEM_PROMPT_CUSTOM_TYPE, data: { text: storedPrompt } },
      { type: "custom", customType: MUADDIB_TOOL_SCHEMAS_CUSTOM_TYPE, data: { schemas: [toolSchema] } },
      { type: "model_change", provider: "anthropic", modelId: "claude-sonnet-4-6" },
      ...legacyMessages.map((message) => ({ type: "message", message })),
    ];
    let parentId: string | null = null;
    const lines = entries.map((entry, i) => {
      if (i === 0) return JSON.stringify(entry);
      const id = `e${i}`;
      const line = JSON.stringify({ ...entry, id, parentId, timestamp: new Date(i).toISOString() });
      parentId = id;
      return line;
    });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(sessionFile, lines.join("\n") + "\n");

    const authStorage = AuthStore.inMemory({ anthropic: { type: "api_key", key: "unit-test" } });
    const tool = createSessionQueryTool({ authStorage, modelAdapter: new PiAiModelAdapter({ authStorage }), arc });
    const result = await tool.execute!("tc-legacy", { sessionId: slug, question: "recap please" });
    expect((result.content[0] as { text: string }).text).toContain("canned faux reply");

    expect(captured).toHaveLength(1);
    const req = captured[0]!;
    expect(req.roles[0]).toBe("system");
    expect(req.roles.filter((role) => role === "system")).toHaveLength(1);
    expect(req.systemPrompt).toBe(storedPrompt);
    expect(req.tools).toEqual([toolSchema]);
    expect(JSON.stringify(req.messages.slice(0, 2))).toBe(JSON.stringify(legacyMessages));
    expect(req.messages).toHaveLength(3);
  });
});
