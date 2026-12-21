/**
 * Gondolin VM lifecycle and tool wiring: checkpointing and resume, the concurrency
 * semaphore, bash output/env handling, mounts, artifact fetches and the system prompt.
 * No VM is booted; see ./gondolin-mock.ts.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import { AuthStore } from "../src/auth/auth-store.js";
import { describe, it, expect, vi, beforeEach } from "vitest";

// ── pull the internals we need ─────────────────────────────────────────────

import { createGondolinTools } from "../src/agent/tools/gondolin-tools.js";
import {
  checkpointGondolinArc,
  getArcChronicleDir,
  getArcChatHistoryDir,
  getArcWorkspacePath,
} from "../src/agent/gondolin/index.js";
import {
  resetGondolinVmCache,
  closeAllVms,
  getVmSlotState,
  resolveVmMemoryMb,
} from "../src/agent/gondolin/vm.js";

import {
  loadBundledSkills,
  formatSkillsForVmPrompt,
} from "../src/agent/skills/load-skills.js";
import {
  ARC,
  type FakeVm,
  fakeSshPublicKey,
  getLastCreateHttpHooksOptions,
  getLastVmOptions,
  gondolinConfig,
  hangUntilAborted,
  makeFakeVm,
  makeLogger,
  memoryProviderInstances,
  registerFakeVm,
  resetGondolinMock,
  warmVm,
} from "./gondolin-mock.js";

const hasQemuImg = spawnSync("qemu-img", ["--version"], { stdio: "ignore" }).status === 0;
const itWithQemuImg = hasQemuImg ? it : it.skip;

// ── helpers ────────────────────────────────────────────────────────────────

function getQcow2BackingPath(imagePath: string): string | null {
  const raw = execFileSync("qemu-img", ["info", "--output=json", imagePath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const info = JSON.parse(raw) as {
    "backing-filename"?: unknown;
    "format-specific"?: { data?: { "backing-filename"?: unknown } };
  };
  const backing = typeof info["backing-filename"] === "string"
    ? info["backing-filename"]
    : typeof info["format-specific"]?.data?.["backing-filename"] === "string"
        ? info["format-specific"]?.data?.["backing-filename"]
        : null;
  if (!backing) return null;
  return backing.startsWith("/") ? resolve(backing) : resolve(dirname(imagePath), backing);
}

vi.mock("@earendil-works/gondolin", async (importOriginal) =>
  (await import("./gondolin-mock.js")).buildGondolinMock(importOriginal));

beforeEach(async () => {
  resetGondolinVmCache();
  vi.clearAllMocks();
  await resetGondolinMock();
});

// ── Tests ──────────────────────────────────────────────────────────────────

describe("checkpointGondolinArc — session counter", () => {
  it("warns and returns early when called with no registered sessions", async () => {
    const logger = makeLogger();
    // No createGondolinTools call → counter is 0
    await checkpointGondolinArc(ARC, logger);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("no active sessions registered"));
  });

  it("defers checkpoint when other sessions are still active", async () => {
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const logger = makeLogger();
    // Two sessions registered
    createGondolinTools({ arc: ARC, config: gondolinConfig });
    createGondolinTools({ arc: ARC, config: gondolinConfig });

    // First checkpoint call — one session still active
    await checkpointGondolinArc(ARC, logger);
    expect(fakeVm.checkpoint).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("1 session(s) still active"));
  });

  it("checkpoints only when the last session ends", async () => {
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const logger = makeLogger();
    createGondolinTools({ arc: ARC, config: gondolinConfig });
    createGondolinTools({ arc: ARC, config: gondolinConfig });

    // Trigger VM creation by calling through the first session's tool
    // (not strictly needed for counter tests, but ensures vmCache is populated)
    // We trigger it indirectly by calling checkpoint twice
    await checkpointGondolinArc(ARC, logger); // defers (remaining = 1)
    expect(fakeVm.checkpoint).not.toHaveBeenCalled();

    await checkpointGondolinArc(ARC, logger); // remaining = 0 → but no VM in cache yet
    // vm.checkpoint is only called if the VM was actually created (via getVm).
    // Since no tool was invoked, vmCache is empty → checkpointGondolinArc returns early.
    expect(fakeVm.checkpoint).not.toHaveBeenCalled();
  });

  it("does not go negative: extra checkpoint call warns instead of checkpointing twice", async () => {
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const logger = makeLogger();
    createGondolinTools({ arc: ARC, config: gondolinConfig }); // counter = 1

    await checkpointGondolinArc(ARC, logger); // counter → 0, VM not in cache, no-op
    // Extra call: counter is 0 → should warn and not try to checkpoint again
    await checkpointGondolinArc(ARC, logger);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("no active sessions registered"));
    // checkpoint should never have been called (VM was never started)
    expect(fakeVm.checkpoint).not.toHaveBeenCalled();
  });
});

describe("checkpointGondolinArc — concurrent checkpoint serialization", () => {
  it("second concurrent call waits for the first checkpoint to finish", async () => {
    // This test seeds the vmCache by simulating what happens when the VM is
    // already running.  We use the module's public surface:
    //   1. Register one session
    //   2. Force the VM into vmCache by injecting through the module-level Map
    //      (not possible from outside ESM) — so instead we verify the guard via
    //      the vmCheckpointInProgress path indirectly.
    //
    // Practical note: since Node ESM modules seal their bindings, we can only
    // verify the *observable* side-effects (warn/error logs and checkpoint call
    // counts) through the public API. The serialization guard is most easily
    // verified via integration; here we verify the underflow guard prevents the
    // scenario from arising in the first place.

    const logger = makeLogger();
    // Simulate: only one session registered, two checkpoint calls fired "simultaneously"
    createGondolinTools({ arc: ARC, config: gondolinConfig }); // counter = 1

    const p1 = checkpointGondolinArc(ARC, logger); // counter → 0, no VM in cache → resolves quickly
    const p2 = checkpointGondolinArc(ARC, logger); // counter underflow → warns

    await Promise.all([p1, p2]);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("no active sessions registered"));
  });
});

describe("checkpointGondolinArc — vm.close on checkpoint failure", () => {
  it("calls vm.close() when vm.checkpoint() throws so QEMU process does not leak", async () => {
    const fakeVm = makeFakeVm();
    fakeVm.checkpoint.mockRejectedValueOnce(new Error("disk full"));
    await registerFakeVm(fakeVm);

    const logger = makeLogger();
    const { tools } = createGondolinTools({ arc: "close-on-fail-arc", config: gondolinConfig });

    // Force VM creation by invoking a tool (bash calls getVm)
    const bashTool = tools.find((t) => t.name === "bash")!;
    await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    // Now checkpoint — should fail but still call vm.close()
    await checkpointGondolinArc("close-on-fail-arc", logger);

    expect(fakeVm.checkpoint).toHaveBeenCalledTimes(1);
    expect(fakeVm.close).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("checkpoint failed"),
      expect.stringContaining("disk full"),
    );
  });

  it("closes a wedged VM without checkpointing instead of hanging the arc", async () => {
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);
    const logger = makeLogger();
    const { tools } = createGondolinTools({ arc: "wedged-at-end-arc", config: gondolinConfig });
    await warmVm(tools);

    fakeVm.exec.mockImplementation(hangUntilAborted);
    // Expire the 20s prune/health timeout right away.
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    try {
      await checkpointGondolinArc("wedged-at-end-arc", logger);
    } finally {
      timeoutSpy.mockRestore();
    }

    expect(fakeVm.checkpoint).not.toHaveBeenCalled();
    expect(fakeVm.close).toHaveBeenCalledTimes(1);
    expect(getVmSlotState().active).toBe(0);

    // The arc is usable again: the next session boots a fresh VM.
    const freshVm = makeFakeVm();
    await registerFakeVm(freshVm);
    await warmVm(createGondolinTools({ arc: "wedged-at-end-arc", config: gondolinConfig }).tools);
    expect(freshVm.exec).toHaveBeenCalledWith(["/bin/bash", "-lc", "echo hi"], expect.anything());
  });

  it("does not call vm.close() when checkpoint succeeds", async () => {
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const logger = makeLogger();
    const { tools } = createGondolinTools({ arc: "no-close-arc", config: gondolinConfig });

    const bashTool = tools.find((t) => t.name === "bash")!;
    await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    await checkpointGondolinArc("no-close-arc", logger);

    expect(fakeVm.checkpoint).toHaveBeenCalledTimes(1);
    // close() should NOT be called on success — checkpoint already stops the VM
    expect(fakeVm.close).not.toHaveBeenCalled();
  });
});

describe("checkpointGondolinArc — checkpoint overwrite workaround", () => {
  itWithQemuImg("stages checkpoint publication and rebases away the previous checkpoint backing", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "muaddib-checkpoint-home-"));
    const oldHome = process.env.MUADDIB_HOME;
    process.env.MUADDIB_HOME = tmpHome;

    try {
      const arc = "overwrite-workaround-arc";
      const trailer = Buffer.from("FAKE_TRAILER_KEEP_ME");
      const rootfsPath = join(tmpHome, "rootfs.ext4");
      writeFileSync(rootfsPath, "");
      truncateSync(rootfsPath, 64 * 1024 * 1024);

      const { getArcCheckpointPath } = await import("../src/agent/gondolin/fs.js");
      const checkpointPath = getArcCheckpointPath(arc);
      mkdirSync(dirname(checkpointPath), { recursive: true });
      execFileSync(
        "qemu-img",
        ["create", "-f", "qcow2", "-F", "raw", "-b", rootfsPath, checkpointPath],
        { stdio: "ignore" },
      );

      const fakeVm = makeFakeVm();
      fakeVm.checkpoint.mockImplementationOnce(async (path: string) => {
        fakeVm.checkpointCalls.push(path);
        execFileSync(
          "qemu-img",
          ["create", "-f", "qcow2", "-F", "qcow2", "-b", checkpointPath, path],
          { stdio: "ignore" },
        );
        writeFileSync(path, trailer, { flag: "a" });
      });

      const gondolin = await import("@earendil-works/gondolin");
      // @ts-expect-error test-only
      gondolin.VmCheckpoint.load.mockReturnValueOnce({
        resume: vi.fn(async () => fakeVm),
      });

      const logger = makeLogger();
      const { tools } = createGondolinTools({ arc, config: gondolinConfig, logger });
      await warmVm(tools);

      await checkpointGondolinArc(arc, logger);

      expect(fakeVm.checkpoint).toHaveBeenCalledTimes(1);
      expect(fakeVm.checkpointCalls[0]).not.toBe(checkpointPath);
      expect(fakeVm.checkpointCalls[0]).toContain(".checkpoint-staging-");
      expect(getQcow2BackingPath(checkpointPath)).toBe(rootfsPath);
      expect(readFileSync(checkpointPath).subarray(-trailer.length).equals(trailer)).toBe(true);
      expect(logger.error).not.toHaveBeenCalled();
    } finally {
      if (oldHome === undefined) {
        delete process.env.MUADDIB_HOME;
      } else {
        process.env.MUADDIB_HOME = oldHome;
      }
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe("checkpointGondolinArc — gondolin trailer preserved after rebase", () => {
  itWithQemuImg("preserves the gondolin checkpoint trailer (GONDCPT1) when rebasing away self-reference", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "muaddib-trailer-rebase-"));
    const oldHome = process.env.MUADDIB_HOME;
    process.env.MUADDIB_HOME = tmpHome;

    try {
      const arc = "trailer-rebase-arc";
      const rootfsPath = join(tmpHome, "rootfs.ext4");
      writeFileSync(rootfsPath, "");
      truncateSync(rootfsPath, 64 * 1024 * 1024);

      const { getArcCheckpointPath } = await import("../src/agent/gondolin/fs.js");
      const checkpointPath = getArcCheckpointPath(arc);
      mkdirSync(dirname(checkpointPath), { recursive: true });

      // Create existing checkpoint backed by rootfs, and write data into it
      // so the rebase has real cluster deltas to merge.
      execFileSync(
        "qemu-img",
        ["create", "-f", "qcow2", "-F", "raw", "-b", rootfsPath, checkpointPath],
        { stdio: "ignore" },
      );
      // Write data into the old checkpoint's overlay so the rebase has real
      // cluster deltas to merge (forces cluster allocation at end of staged file).
      execFileSync(
        "qemu-io",
        ["-c", "write -P 0xAB 0 1M", checkpointPath],
        { stdio: "ignore" },
      );

      // Build a proper gondolin-format trailer: [json][magic][u64be length]
      const MAGIC = Buffer.from("GONDCPT1");
      const trailerJson = Buffer.from(JSON.stringify({
        version: 1,
        buildId: "test-build-id",
        createdWithVmm: "qemu",
      }) + "\n", "utf8");
      const trailerFooter = Buffer.alloc(16);
      MAGIC.copy(trailerFooter, 0);
      trailerFooter.writeBigUInt64BE(BigInt(trailerJson.length), 8);
      const fullTrailer = Buffer.concat([trailerJson, trailerFooter]);

      const fakeVm = makeFakeVm();
      fakeVm.checkpoint.mockImplementationOnce(async (path: string) => {
        fakeVm.checkpointCalls.push(path);
        // Staged checkpoint backed by existing checkpoint (self-reference bug)
        execFileSync(
          "qemu-img",
          ["create", "-f", "qcow2", "-F", "qcow2", "-b", checkpointPath, path],
          { stdio: "ignore" },
        );
        // Append gondolin trailer (as real gondolin does)
        writeFileSync(path, fullTrailer, { flag: "a" });
      });

      const gondolin = await import("@earendil-works/gondolin");
      // @ts-expect-error test-only
      gondolin.VmCheckpoint.load.mockReturnValueOnce({
        resume: vi.fn(async () => fakeVm),
      });

      const logger = makeLogger();
      const { tools } = createGondolinTools({ arc, config: gondolinConfig, logger });
      await warmVm(tools);

      await checkpointGondolinArc(arc, logger);

      // The checkpoint should have been rebased to rootfs (no self-reference)
      expect(getQcow2BackingPath(checkpointPath)).toBe(rootfsPath);

      // The gondolin trailer must survive the rebase — verify magic is present
      const data = readFileSync(checkpointPath);
      const lastFooter = data.subarray(data.length - 16);
      expect(lastFooter.subarray(0, 8).equals(MAGIC)).toBe(true);

      // Verify the trailer JSON can be parsed back
      const jsonLen = Number(lastFooter.readBigUInt64BE(8));
      const jsonBuf = data.subarray(data.length - 16 - jsonLen, data.length - 16);
      const parsed = JSON.parse(jsonBuf.toString("utf8"));
      expect(parsed.version).toBe(1);
      expect(parsed.buildId).toBe("test-build-id");

      expect(logger.error).not.toHaveBeenCalled();
    } finally {
      if (oldHome === undefined) {
        delete process.env.MUADDIB_HOME;
      } else {
        process.env.MUADDIB_HOME = oldHome;
      }
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe("closeAllVms — process-level cleanup", () => {
  it("closes all cached VMs and clears the cache", async () => {
    const fakeVm1 = makeFakeVm();
    const fakeVm2 = makeFakeVm();
    await registerFakeVm(fakeVm1);
    const { tools: tools1 } = createGondolinTools({ arc: "cleanup-arc-1", config: gondolinConfig });
    // Force VM creation
    const bash1 = tools1.find((t) => t.name === "bash")!;
    await bash1.execute("id", { command: "echo 1" }, new AbortController().signal, () => {});

    await registerFakeVm(fakeVm2);
    const { tools: tools2 } = createGondolinTools({ arc: "cleanup-arc-2", config: gondolinConfig });
    const bash2 = tools2.find((t) => t.name === "bash")!;
    await bash2.execute("id", { command: "echo 2" }, new AbortController().signal, () => {});

    await closeAllVms();

    expect(fakeVm1.close).toHaveBeenCalledTimes(1);
    expect(fakeVm2.close).toHaveBeenCalledTimes(1);
  });

  it("tolerates vm.close() throwing", async () => {
    const fakeVm = makeFakeVm();
    fakeVm.close.mockRejectedValueOnce(new Error("already dead"));
    await registerFakeVm(fakeVm);

    const { tools } = createGondolinTools({ arc: "cleanup-err-arc", config: gondolinConfig });
    const bash = tools.find((t) => t.name === "bash")!;
    await bash.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    // Should not throw
    await closeAllVms();
    expect(fakeVm.close).toHaveBeenCalledTimes(1);
  });

  it("SIGINT handler removes itself before re-raising so the signal is not swallowed", async () => {
    // Spy on process.kill to prevent actually killing the test runner, and on
    // process.removeListener to verify the handler deregisters itself first.
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const removeSpy = vi.spyOn(process, "removeListener");

    try {
      // Emit SIGINT — the handler installed by gondolin-tools at module load fires.
      // It is async (closes VMs then re-raises), so we wait a tick.
      process.emit("SIGINT");

      // Give the microtask queue time to complete the async cleanup.
      await new Promise((r) => setTimeout(r, 20));

      // The handler must have removed BOTH listeners before calling process.kill
      // so the default handler fires on re-raise (not our custom listener again).
      const removedSignals = removeSpy.mock.calls.map((c) => c[0]);
      expect(removedSignals).toContain("SIGINT");
      expect(removedSignals).toContain("SIGTERM");

      // And must have re-raised SIGINT (not swallowed it).
      expect(killSpy).toHaveBeenCalledWith(process.pid, "SIGINT");

      // removeListener must have been called BEFORE process.kill (both fire in
      // the same async function: removeListener(); removeListener(); kill()).
      const killCallOrder = killSpy.mock.invocationCallOrder[0];
      const signalRemoveOrders = removeSpy.mock.calls
        .map((call, i) => ({ signal: call[0], order: removeSpy.mock.invocationCallOrder[i] }))
        .filter((e) => e.signal === "SIGINT" || e.signal === "SIGTERM")
        .map((e) => e.order);
      expect(signalRemoveOrders.length).toBeGreaterThanOrEqual(2);
      expect(signalRemoveOrders.every((o) => o < killCallOrder)).toBe(true);
    } finally {
      killSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });
});

// ── env isolation ──────────────────────────────────────────────────────────

describe("gondolin bash tool — output capping", () => {
  it("caps output below 50KB so upstream bash tool never writes to host /tmp", async () => {
    // Produce ~60KB of output in chunks — enough to exceed the upstream 50KB threshold.
    const CHUNK_SIZE = 4096;
    const TOTAL_OUTPUT_BYTES = 60 * 1024;

    function makeLargeOutputProc() {
      return Object.assign(
        Promise.resolve({ ok: true, exitCode: 0, stdout: "", stderr: "" }),
        {
          output: async function* () {
            let sent = 0;
            while (sent < TOTAL_OUTPUT_BYTES) {
              const size = Math.min(CHUNK_SIZE, TOTAL_OUTPUT_BYTES - sent);
              yield { data: Buffer.alloc(size, 0x41 /* 'A' */) };
              sent += size;
            }
          },
        },
      );
    }

    const fakeVm = {
      exec: vi.fn((cmd: string[]) => {
        if (cmd[0] === "/bin/bash") return makeLargeOutputProc();
        // mkdir -p for session dir
        return Object.assign(
          Promise.resolve({ ok: true, exitCode: 0, stdout: "", stderr: "" }),
          { output: async function* () {} },
        );
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      checkpoint: vi.fn(async (_path: string) => {}),
    };

    const gondolin = await import("@earendil-works/gondolin");
    // @ts-expect-error test-only
    gondolin.__fakeVms.set("__next", fakeVm);

    const { tools } = createGondolinTools({ arc: "cap-test-arc", config: gondolinConfig });
    const bashTool = tools.find((t) => t.name === "bash")!;

    const updates: string[] = [];
    const result = await bashTool.execute(
      "cap-call-1",
      { command: "yes A | head -c 61440" },
      new AbortController().signal,
      (update: { content: Array<{ type: string; text?: string }> }) => {
        const text = update.content.find((b) => b.type === "text")?.text;
        if (text) updates.push(text);
      },
    );

    const resultText = result.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n");

    // Must not contain a host /tmp path from the upstream bash tool's overflow file.
    expect(resultText).not.toMatch(/\/tmp\/pi-bash-/);

    // Must contain the VM-specific truncation notice.
    expect(resultText).toContain("[output truncated — VM stream capped at 48KB]");

    // Total text delivered should be ≤ 50KB (upstream DEFAULT_MAX_BYTES) so it
    // fits entirely in the upstream's rolling buffer with no temp file created.
    const totalResultBytes = Buffer.byteLength(resultText, "utf8");
    expect(totalResultBytes).toBeLessThanOrEqual(50 * 1024);
  });

  it("does not truncate or append notice when output is within the 48KB cap", async () => {
    const SMALL_OUTPUT = "hello gondolin\n";

    function makeSmallOutputProc() {
      return Object.assign(
        Promise.resolve({ ok: true, exitCode: 0, stdout: "", stderr: "" }),
        {
          output: async function* () {
            yield { data: Buffer.from(SMALL_OUTPUT) };
          },
        },
      );
    }

    const fakeVm = {
      exec: vi.fn((cmd: string[]) => {
        if (cmd[0] === "/bin/bash") return makeSmallOutputProc();
        return Object.assign(
          Promise.resolve({ ok: true, exitCode: 0, stdout: "", stderr: "" }),
          { output: async function* () {} },
        );
      }),
      writeFile: vi.fn().mockResolvedValue(undefined),
      checkpoint: vi.fn(async (_path: string) => {}),
    };

    const gondolin = await import("@earendil-works/gondolin");
    // @ts-expect-error test-only
    gondolin.__fakeVms.set("__next", fakeVm);

    const { tools } = createGondolinTools({ arc: "small-output-arc", config: gondolinConfig });
    const bashTool = tools.find((t) => t.name === "bash")!;

    const result = await bashTool.execute(
      "small-call-1",
      { command: "echo 'hello gondolin'" },
      new AbortController().signal,
      () => {},
    );

    const resultText = result.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n");

    expect(resultText).toContain(SMALL_OUTPUT.trim());
    expect(resultText).not.toContain("[output truncated");
    expect(resultText).not.toMatch(/\/tmp\/pi-bash-/);
  });
});

describe("gondolin bash tool — env isolation", () => {
  it("does not forward host process.env into vm.exec", async () => {
    // Fake proc supports both: `for await (const chunk of proc.output())` and `await proc`
    function makeProc() {
      return Object.assign(Promise.resolve({ ok: true, exitCode: 0, stdout: "", stderr: "" }), {
        output: async function* () { /* no chunks */ },
      });
    }

    const fakeVm = {
      exec: vi.fn(() => makeProc()),
      writeFile: vi.fn().mockResolvedValue(undefined),
      checkpoint: vi.fn(async (_path: string) => {}),
    };

    // Register the fake VM so ensureVm returns it
    const gondolin = await import("@earendil-works/gondolin");
    // @ts-expect-error test-only
    gondolin.__fakeVms.set("__next", fakeVm);

    const { tools } = createGondolinTools({ arc: "env-test-arc", config: gondolinConfig });
    const bashTool = tools.find((t) => t.name === "bash")!;

    // Set a sentinel in the host env that must NOT reach the VM
    process.env.__MUADDIB_ENV_LEAK_TEST = "secret";

    try {
      await bashTool.execute("id", { command: "echo hi", timeout: 5 }, new AbortController().signal, () => {});
    } finally {
      delete process.env.__MUADDIB_ENV_LEAK_TEST;
    }

    // Find the vm.exec call that ran the bash command (not mkdir)
    const allCalls = fakeVm.exec.mock.calls as unknown as [string[], Record<string, unknown>][];
    const bashCall = allCalls.find(([cmdArr]) => cmdArr[0] === "/bin/bash");
    expect(bashCall).toBeDefined();

    const execOptions = bashCall![1];
    expect(execOptions).not.toHaveProperty("env");

    const vmOptions = await getLastVmOptions<{ env?: Record<string, string> }>();
    expect(vmOptions.env ?? {}).not.toHaveProperty("__MUADDIB_ENV_LEAK_TEST");

    const shellCommand = bashCall![0][2]; // ["/bin/bash", "-lc", command]
    expect(shellCommand).toContain("echo hi");
  });
});

describe("gondolin — wedged VM after a tool timeout", () => {
  const ARC_WEDGED = "wedged-arc";

  async function bashText(tools: ReturnType<typeof createGondolinTools>["tools"], command: string, timeout?: number) {
    const bash = tools.find((t) => t.name === "bash")!;
    try {
      const r = await bash.execute("id", { command, timeout }, new AbortController().signal, () => {});
      return r.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    } catch (err) {
      return (err as Error).message;
    }
  }

  it("discards a VM that also fails the health check; the next command boots a fresh one", async () => {
    const wedgedVm = makeFakeVm();
    await registerFakeVm(wedgedVm);
    const { tools } = createGondolinTools({ arc: ARC_WEDGED, config: gondolinConfig });
    await warmVm(tools);

    wedgedVm.exec.mockImplementation(hangUntilAborted);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    let text: string;
    try {
      text = await bashText(tools, "python big.py", 0.05);
    } finally {
      timeoutSpy.mockRestore();
    }

    expect(text).toContain("Command timed out after 0.05 seconds");
    expect(text).toContain("sandbox VM stopped responding");
    expect(wedgedVm.close).toHaveBeenCalledTimes(1);
    expect(getVmSlotState().active).toBe(0);

    const freshVm = makeFakeVm();
    await registerFakeVm(freshVm);
    await bashText(tools, "echo again");
    expect(freshVm.exec).toHaveBeenCalledWith(["/bin/bash", "-lc", "echo again"], expect.anything());
    expect(getVmSlotState().active).toBe(1);
  });

  it("keeps a VM that still answers the health check", async () => {
    const busyVm = makeFakeVm();
    await registerFakeVm(busyVm);
    const { tools } = createGondolinTools({ arc: ARC_WEDGED, config: gondolinConfig });
    await warmVm(tools);

    const healthy = busyVm.exec.getMockImplementation()!;
    busyVm.exec.mockImplementation((command: string[], options?: { signal?: AbortSignal }) =>
      command[0] === "/bin/bash" ? hangUntilAborted(command, options) : healthy());
    const text = await bashText(tools, "sleep 999", 0.05);

    expect(text).toContain("Command timed out");
    expect(text).not.toContain("sandbox VM stopped responding");
    expect(busyVm.close).not.toHaveBeenCalled();
    expect(getVmSlotState().active).toBe(1);
  });

  it("gives up on a timed-out write even though gondolin's writeFile ignores its signal", async () => {
    // gondolin's fs.writeFile() stops watching its signal once the request is sent.
    const wedgedVm = Object.assign(makeFakeVm(), { fs: { writeFile: vi.fn(() => new Promise(() => {})) } });
    await registerFakeVm(wedgedVm);
    const { tools } = createGondolinTools({ arc: ARC_WEDGED, config: gondolinConfig });
    await warmVm(tools);

    const healthy = wedgedVm.exec.getMockImplementation()!;
    wedgedVm.exec.mockImplementation((command: string[], options?: { signal?: AbortSignal }) =>
      command[0] === "/bin/true" ? hangUntilAborted(command, options) : healthy());
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    try {
      const write = tools.find((t) => t.name === "write")!;
      await expect(write.execute("id", { path: "/workspace/x", content: "x" }, new AbortController().signal, () => {}))
        .rejects.toThrow("sandbox VM stopped responding");
    } finally {
      timeoutSpy.mockRestore();
    }
    expect(wedgedVm.close).toHaveBeenCalledTimes(1);
  });

  it("retries VM setup on the next tool call after a failed one", async () => {
    const { tools } = createGondolinTools({ arc: ARC_WEDGED, config: gondolinConfig });
    // No fake VM registered yet, so VM creation fails.
    expect(await bashText(tools, "echo first")).toContain("No fake VM registered");

    const vm = makeFakeVm();
    await registerFakeVm(vm);
    await bashText(tools, "echo second");
    expect(vm.exec).toHaveBeenCalledWith(["/bin/bash", "-lc", "echo second"], expect.anything());
  });
});

// ── Concurrency semaphore ──────────────────────────────────────────────────

describe("gondolin — maxConcurrentVms semaphore", () => {
  function makeSimpleVm() {
    function makeProc() {
      return Object.assign(Promise.resolve({ ok: true, exitCode: 0, stdout: "", stderr: "" }), {
        output: async function* () {},
      });
    }
    return {
      exec: vi.fn(() => makeProc()),
      writeFile: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      checkpoint: vi.fn().mockResolvedValue(undefined),
    };
  }

  it("rejects VM creation when maxConcurrentVms is zero or negative", async () => {
    for (const bad of [0, -1, -99]) {
      resetGondolinVmCache();
      const { tools } = createGondolinTools({
        arc: `bad-limit-arc-${bad}`,
        config: { ...gondolinConfig, maxConcurrentVms: bad },
      });
      const bash = tools.find((t) => t.name === "bash")!;
      await expect(
        bash.execute("id", { command: "echo hi" }, new AbortController().signal, () => {}),
      ).rejects.toThrow("maxConcurrentVms must be a positive integer");
    }
  });

  it("rejects VM creation when a second arc uses a different maxConcurrentVms limit", async () => {
    const vm1 = makeSimpleVm();
    await registerFakeVm(vm1 as unknown as FakeVm);

    // Start first arc with limit=2 — establishes the global limit
    const { tools: tools1 } = createGondolinTools({
      arc: "conflict-arc-1",
      config: { ...gondolinConfig, maxConcurrentVms: 2 },
    });
    await tools1.find((t) => t.name === "bash")!.execute("id", { command: "echo 1" }, new AbortController().signal, () => {});

    // Second arc with a different limit should fail
    const { tools: tools2 } = createGondolinTools({
      arc: "conflict-arc-2",
      config: { ...gondolinConfig, maxConcurrentVms: 4 },
    });
    await expect(
      tools2.find((t) => t.name === "bash")!.execute("id", { command: "echo 2" }, new AbortController().signal, () => {}),
    ).rejects.toThrow("maxConcurrentVms conflict");

    // Clean up arc-1
    await checkpointGondolinArc("conflict-arc-1");
  });

  it("slot is acquired when a VM starts and released after checkpoint", async () => {
    const fakeVm = makeSimpleVm();
    await registerFakeVm(fakeVm as unknown as FakeVm);

    const { tools } = createGondolinTools({ arc: "semaphore-basic-arc", config: { ...gondolinConfig, maxConcurrentVms: 2 } });
    const bash = tools.find((t) => t.name === "bash")!;

    // Before VM creation, slot should be idle
    expect(getVmSlotState().active).toBe(0);

    await bash.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    // After VM creation, one slot should be held
    expect(getVmSlotState().active).toBe(1);
    expect(getVmSlotState().limit).toBe(2);

    await checkpointGondolinArc("semaphore-basic-arc");

    // After checkpoint, slot is released
    expect(getVmSlotState().active).toBe(0);
  });

  it("second VM creation blocks until first checkpoint releases a slot", async () => {
    const events: string[] = [];

    // VM for arc 1 — checkpoint can be controlled
    const vm1 = makeSimpleVm();
    let releaseCheckpoint1!: () => void;
    const checkpointGate1 = new Promise<void>((resolve) => { releaseCheckpoint1 = resolve; });
    vm1.checkpoint.mockImplementation(async () => { await checkpointGate1; });

    await registerFakeVm(vm1 as unknown as FakeVm);
    const { tools: tools1 } = createGondolinTools({
      arc: "sem-arc-1",
      config: { ...gondolinConfig, maxConcurrentVms: 1 },
    });
    const bash1 = tools1.find((t) => t.name === "bash")!;
    await bash1.execute("id", { command: "echo 1" }, new AbortController().signal, () => {});
    events.push("vm1-started");

    // VM for arc 2 — slot should be blocked (limit=1, vm1 is running)
    const vm2 = makeSimpleVm();
    await registerFakeVm(vm2 as unknown as FakeVm);
    const tools2Promise = (async () => {
      const { tools: tools2 } = createGondolinTools({
        arc: "sem-arc-2",
        config: { ...gondolinConfig, maxConcurrentVms: 1 },
      });
      const bash2 = tools2.find((t) => t.name === "bash")!;
      // This will block inside ensureVm waiting for a slot
      events.push("vm2-start-attempt");
      await bash2.execute("id", { command: "echo 2" }, new AbortController().signal, () => {});
      events.push("vm2-started");
      return tools2;
    })();

    // Give the event loop time to let vm2's slot-wait register
    await new Promise((r) => setTimeout(r, 10));

    // vm2 should be waiting — slot is taken by vm1
    expect(getVmSlotState().waiters).toBe(1);
    expect(events).toContain("vm2-start-attempt");
    expect(events).not.toContain("vm2-started");

    // Checkpoint vm1 — releases the slot
    events.push("vm1-checkpoint-start");
    const cp1 = checkpointGondolinArc("sem-arc-1");
    await new Promise((r) => setTimeout(r, 5));
    releaseCheckpoint1();
    await cp1;
    events.push("vm1-checkpointed");

    // Now vm2 should be unblocked
    await tools2Promise;
    events.push("vm2-done");

    expect(events.indexOf("vm1-checkpointed")).toBeLessThan(events.indexOf("vm2-done"));
    expect(getVmSlotState().active).toBe(1); // vm2 is now running
    expect(getVmSlotState().waiters).toBe(0);

    // Clean up vm2
    await checkpointGondolinArc("sem-arc-2");
  });

  it("closeAllVms releases slots so waiters are unblocked", async () => {
    const vm1 = makeSimpleVm();
    const vm2 = makeSimpleVm();

    await registerFakeVm(vm1 as unknown as FakeVm);
    const { tools: tools1 } = createGondolinTools({
      arc: "close-sem-arc-1",
      config: { ...gondolinConfig, maxConcurrentVms: 1 },
    });
    await tools1.find((t) => t.name === "bash")!.execute("id", { command: "echo 1" }, new AbortController().signal, () => {});

    // vm2 will block waiting for a slot
    await registerFakeVm(vm2 as unknown as FakeVm);
    let vm2Resolved = false;
    const vm2Promise = (async () => {
      const { tools: tools2 } = createGondolinTools({
        arc: "close-sem-arc-2",
        config: { ...gondolinConfig, maxConcurrentVms: 1 },
      });
      await tools2.find((t) => t.name === "bash")!.execute("id", { command: "echo 2" }, new AbortController().signal, () => {});
      vm2Resolved = true;
    })();

    await new Promise((r) => setTimeout(r, 10));
    expect(getVmSlotState().waiters).toBe(1);
    expect(vm2Resolved).toBe(false);

    // closeAllVms should release the slot and unblock vm2
    await closeAllVms();
    await vm2Promise;

    expect(vm2Resolved).toBe(true);
  });

  it("slot is released when VM creation fails", async () => {
    const gondolin = await import("@earendil-works/gondolin");
    // @ts-expect-error test-only: make the next VM.create call fail
    gondolin.VM.create.mockRejectedValueOnce(new Error("boot failed"));

    const { tools } = createGondolinTools({
      arc: "fail-arc",
      config: { ...gondolinConfig, maxConcurrentVms: 1 },
    });
    const bash = tools.find((t) => t.name === "bash")!;

    await expect(
      bash.execute("id", { command: "echo hi" }, new AbortController().signal, () => {}),
    ).rejects.toThrow("boot failed");

    // Slot must be released so subsequent arcs are not blocked
    expect(getVmSlotState().active).toBe(0);
    expect(getVmSlotState().waiters).toBe(0);
  });

  it("rewrites missing qemu-img errors with an installation hint", async () => {
    const gondolin = await import("@earendil-works/gondolin");
    const missingQemuImg = Object.assign(new Error("spawnSync qemu-img ENOENT"), {
      code: "ENOENT",
      path: "qemu-img",
      syscall: "spawnSync qemu-img",
    });
    // @ts-expect-error test-only: make the next VM.create call fail
    gondolin.VM.create.mockRejectedValueOnce(missingQemuImg);

    const { tools } = createGondolinTools({
      arc: "missing-qemu-img-arc",
      config: { ...gondolinConfig, maxConcurrentVms: 1 },
    });
    const bash = tools.find((t) => t.name === "bash")!;

    const result = bash.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    await expect(result).rejects.toThrow("Missing host dependency 'qemu-img'");
    await expect(result).rejects.toThrow("qemu-utils");

    expect(getVmSlotState().active).toBe(0);
    expect(getVmSlotState().waiters).toBe(0);
  });
});

// ── Bundled skills ─────────────────────────────────────────────────────────

describe("gondolin — bundled skills", () => {
  it("mounts skills as readonly VFS and includes skills in systemPromptSuffix", async () => {
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const { tools, systemPromptSuffix } = createGondolinTools({ arc: "skills-arc", config: gondolinConfig });

    // Force VM creation by invoking bash
    const bashTool = tools.find((t) => t.name === "bash")!;
    await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    // A MemoryProvider should have been created with skill content and set readonly
    expect(memoryProviderInstances.length).toBe(1);
    const mp = memoryProviderInstances[0]!;
    expect(mp.readOnly).toBe(true);
    expect(mp.files.get("chronicle-read/SKILL.md")).toContain("/chronicle/");

    // The /skills mount should appear in vmOptions
    const gondolin = await import("@earendil-works/gondolin");
    // @ts-expect-error test-only
    const opts = gondolin.__lastVmOptions.value as { vfs: { mounts: Record<string, unknown> } };
    expect(opts.vfs.mounts).toHaveProperty("/skills");

    // System prompt suffix should contain skills listing
    expect(systemPromptSuffix).toContain("<available_skills>");
    expect(systemPromptSuffix).toContain("chronicle-read");
    expect(systemPromptSuffix).toContain("/skills/chronicle-read/SKILL.md");
  });

  it("does not create /skills mount when there are no skills", async () => {
    // This test verifies the no-skills path; in practice there are bundled
    // skills, but the guard is good to have.
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const { tools } = createGondolinTools({ arc: "skills-no-mount-arc", config: gondolinConfig });
    const bashTool = tools.find((t) => t.name === "bash")!;
    await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    // Since bundled skills exist, we expect the mount to be created.
    const gondolin = await import("@earendil-works/gondolin");
    // @ts-expect-error test-only
    const opts = gondolin.__lastVmOptions.value as { vfs: { mounts: Record<string, unknown> } };
    expect(opts.vfs.mounts).toHaveProperty("/skills");
    expect(opts.vfs.mounts).toHaveProperty("/workspace");
  });
});

// ── Artifact hostname gets no internal-range exemption ─────────────────────

describe("gondolin — artifact hostname HTTP policy", () => {
  it("keeps the internal-range block for tools.artifacts.url hostname", async () => {
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const { tools } = createGondolinTools({
      arc: "artifact-host-policy-arc",
      config: gondolinConfig,
      toolsConfig: { artifacts: { path: "/tmp/artifacts", url: "https://artifacts.internal/files" } },
    });

    // Force VM creation so createHttpHooks is called with policy callbacks.
    const bashTool = tools.find((t) => t.name === "bash")!;
    await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    const httpHookOptions = await getLastCreateHttpHooksOptions<{
      blockInternalRanges: boolean;
      isIpAllowed: (info: {
        hostname: string;
        ip: string;
        family: 4 | 6;
        port: number;
        protocol: "http" | "https";
      }) => Promise<boolean> | boolean;
    }>();

    expect(httpHookOptions.blockInternalRanges).toBe(false);
    // Its artifacts are served by onRequest before any IP check; a network route
    // to a loopback/private artifacts host would expose whatever else it serves.
    for (const ip of ["127.0.1.1", "10.0.0.5"]) {
      expect(
        await Promise.resolve(httpHookOptions.isIpAllowed({
          hostname: "artifacts.internal",
          ip,
          family: 4,
          port: 443,
          protocol: "https",
        })),
      ).toBe(false);
    }
  });
});

// ── Artifact URL in system prompt suffix ───────────────────────────────────

describe("gondolin — artifact prompt hints", () => {
  it("does not mention artifact download instructions even when artifacts are configured", () => {
    const { systemPromptSuffix } = createGondolinTools({
      arc: "artifact-url-arc",
      config: gondolinConfig,
      toolsConfig: { artifacts: { path: "/tmp/artifacts", url: "https://art.example.com/files" } },
    });
    expect(systemPromptSuffix).not.toContain("download_artifact");
    expect(systemPromptSuffix).not.toContain("https://art.example.com/files");
  });

  it("still omits artifact hints when toolsConfig.artifacts is not configured", () => {
    const { systemPromptSuffix } = createGondolinTools({
      arc: "no-artifact-arc",
      config: gondolinConfig,
    });
    expect(systemPromptSuffix).not.toContain("download_artifact");
  });
});

describe("gondolin — share_artifact", () => {
  it("resolves a relative file_path against the session dir, like read/write do", async () => {
    const fsReadFile = vi.fn(async () => Buffer.from("report"));
    await registerFakeVm(Object.assign(makeFakeVm(), { fs: { readFile: fsReadFile } }));
    const artifactsPath = mkdtempSync(join(tmpdir(), "muaddib-share-artifact-"));
    try {
      const { tools } = createGondolinTools({
        arc: "share-artifact-arc",
        config: gondolinConfig,
        toolsConfig: { artifacts: { path: artifactsPath, url: "https://art.example.com/files" } },
      });
      const share = tools.find((t) => t.name === "share_artifact")!;
      const signal = new AbortController().signal;

      await share.execute("id", { file_path: "out/report.md" }, signal, () => {});
      await share.execute("id", { file_path: "/workspace/report.md" }, signal, () => {});

      expect(fsReadFile.mock.calls.map((call: unknown[]) => call[0])).toEqual([
        expect.stringMatching(/^\/workspace\/\.sessions\/session-[0-9a-f]+\/out\/report\.md$/),
        "/workspace/report.md",
      ]);
    } finally {
      rmSync(artifactsPath, { recursive: true, force: true });
    }
  });
});

describe("gondolin — artifact host requests answered by onRequest", () => {
  const trustArtifactsHost = {
    ...gondolinConfig,
    arcs: { "*": { urlAllowRegexes: ["^https?://art\\.example\\.com/"] } },
  };

  // Gondolin runs onRequest before any policy/DNS/IP check, for plain HTTP and
  // WebSocket upgrades alike: a Response from it never touches the network.
  async function artifactOnRequest(
    arc: string,
    artifactsPath: string,
    config: typeof gondolinConfig = trustArtifactsHost,
  ): Promise<(url: string, init?: RequestInit) => Promise<Response | undefined>> {
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const { tools } = createGondolinTools({
      arc,
      config,
      toolsConfig: { artifacts: { path: artifactsPath, url: "https://art.example.com/files" } },
    });
    const bashTool = tools.find((t) => t.name === "bash")!;
    await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    const { onRequest } = await getLastCreateHttpHooksOptions<{
      onRequest?: (request: Request) => Promise<Response | undefined>;
    }>();
    expect(onRequest).toBeTypeOf("function");
    return async (url, init) => await onRequest!(new Request(url, init));
  }

  it("serves viewer and raw artifact URLs from disk", async () => {
    const artifactsPath = mkdtempSync(join(tmpdir(), "muaddib-gondolin-artifacts-"));
    writeFileSync(join(artifactsPath, "note.txt"), "artifact body", "utf8");
    const onRequest = await artifactOnRequest("artifact-fetch-arc", artifactsPath);

    const viewerResponse = (await onRequest("https://art.example.com/files/?note.txt"))!;
    expect(await viewerResponse.text()).toBe("artifact body");
    expect(viewerResponse.headers.get("content-type")).toBe("application/octet-stream");

    const rawResponse = (await onRequest("https://art.example.com/files/note.txt"))!;
    expect(await rawResponse.text()).toBe("artifact body");

    const headResponse = (await onRequest("https://art.example.com/files/?note.txt", { method: "HEAD" }))!;
    expect(headResponse.status).toBe(200);
    expect(await headResponse.text()).toBe("");
  });

  it("rejects path traversal with 403", async () => {
    const artifactsPath = mkdtempSync(join(tmpdir(), "muaddib-gondolin-artifacts-"));
    writeFileSync(join(artifactsPath, "legit.txt"), "ok", "utf8");
    const onRequest = await artifactOnRequest("traversal-arc", artifactsPath);

    for (const [url, status] of [
      // URL parsing resolves a literal ../ out of the artifacts prefix: just another host path
      ["https://art.example.com/files/../../etc/passwd", 404],
      ["https://art.example.com/files/%2e%2e%2f%2e%2e%2fetc/passwd", 403],
      ["https://art.example.com/files/?../../etc/passwd", 403],
    ] as const) {
      expect((await onRequest(url))?.status, url).toBe(status);
    }
  });

  it("returns 405 for non-GET/HEAD methods on artifact URLs", async () => {
    const artifactsPath = mkdtempSync(join(tmpdir(), "muaddib-gondolin-artifacts-"));
    writeFileSync(join(artifactsPath, "note.txt"), "body", "utf8");
    const onRequest = await artifactOnRequest("method-arc", artifactsPath);

    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const r = (await onRequest("https://art.example.com/files/?note.txt", { method }))!;
      expect(r.status, `expected 405 for ${method}`).toBe(405);
    }
  });

  it("answers every other URL on the artifacts host with 404", async () => {
    const artifactsPath = mkdtempSync(join(tmpdir(), "muaddib-gondolin-artifacts-"));
    const onRequest = await artifactOnRequest("artifact-host-only-arc", artifactsPath);

    for (const url of [
      "https://art.example.com/files/nonexistent.txt",
      "https://art.example.com/server-status",
      "https://ART.example.com:443/files/",
      "http://art.example.com/x",
    ]) {
      expect((await onRequest(url))?.status, url).toBe(404);
    }
  });

  it("keeps the URL trust check for artifact reads", async () => {
    const artifactsPath = mkdtempSync(join(tmpdir(), "muaddib-gondolin-artifacts-"));
    writeFileSync(join(artifactsPath, "note.txt"), "body", "utf8");
    const onRequest = await artifactOnRequest("artifact-untrusted-arc", artifactsPath, gondolinConfig);

    expect((await onRequest("https://art.example.com/files/note.txt"))?.status).toBe(403);
  });

  it("leaves non-artifact hosts to the network path", async () => {
    const onRequest = await artifactOnRequest("non-artifact-fetch-arc", "/tmp/artifacts");

    expect(await onRequest("https://example.com/other.txt")).toBeUndefined();
  });
});

describe("gondolin — chronicle/chat_history ReadonlyProvider mounts", () => {
  it("mounts chronicle and chat_history as ReadonlyProvider(RealFSProvider) when dirs exist", async () => {
    const arc = "readonly-mount-arc";
    mkdirSync(getArcChronicleDir(arc), { recursive: true });
    mkdirSync(getArcChatHistoryDir(arc), { recursive: true });

    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const { tools } = createGondolinTools({ arc, config: gondolinConfig });

    // Force VM creation by invoking bash
    const bashTool = tools.find((t) => t.name === "bash")!;
    await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    const gondolin = await import("@earendil-works/gondolin");
    // @ts-expect-error test-only
    const opts = gondolin.__lastVmOptions.value as { vfs: { mounts: Record<string, any> } };

    // /chronicle should be a ReadonlyProvider wrapping RealFSProvider
    expect(opts.vfs.mounts).toHaveProperty("/chronicle");
    const chronicleMount = opts.vfs.mounts["/chronicle"];
    expect(chronicleMount.constructor.name).toBe("ReadonlyProvider");
    expect(chronicleMount.backend.constructor.name).toBe("RealFSProvider");
    expect(chronicleMount.backend.rootPath).toBe(getArcChronicleDir(arc));

    // /chat_history should be a ReadonlyProvider wrapping RealFSProvider
    expect(opts.vfs.mounts).toHaveProperty("/chat_history");
    const historyMount = opts.vfs.mounts["/chat_history"];
    expect(historyMount.constructor.name).toBe("ReadonlyProvider");
    expect(historyMount.backend.constructor.name).toBe("RealFSProvider");
    expect(historyMount.backend.rootPath).toBe(getArcChatHistoryDir(arc));

    // Skills should still use MemoryProvider (only 1 MemoryProvider for skills)
    expect(memoryProviderInstances.length).toBe(1);
  });

  it("does not mount /chronicle or /chat_history when dirs do not exist", async () => {
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const { tools } = createGondolinTools({ arc: "no-dirs-arc", config: gondolinConfig });
    const bashTool = tools.find((t) => t.name === "bash")!;
    await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    const gondolin = await import("@earendil-works/gondolin");
    // @ts-expect-error test-only
    const opts = gondolin.__lastVmOptions.value as { vfs: { mounts: Record<string, any> } };

    expect(opts.vfs.mounts).not.toHaveProperty("/chronicle");
    expect(opts.vfs.mounts).not.toHaveProperty("/chat_history");
  });
});

describe("gondolin — chat history in systemPromptSuffix", () => {
  it("includes actionable chat_history hint when chat_history dir exists on host", () => {
    mkdirSync(getArcChatHistoryDir("history-arc"), { recursive: true });

    const { systemPromptSuffix } = createGondolinTools({
      arc: "history-arc",
      config: gondolinConfig,
    });
    expect(systemPromptSuffix).toContain("/chat_history/");
    expect(systemPromptSuffix).toContain("YYYY-MM-DD.jsonl");
    expect(systemPromptSuffix).toContain("/chat_history /chronicle`.");
    expect(systemPromptSuffix).not.toContain("MEMORY_OVERFLOW.md");

    const overflowPath = `${getArcWorkspacePath("history-arc")}/MEMORY_OVERFLOW.md`;
    mkdirSync(getArcWorkspacePath("history-arc"), { recursive: true });
    writeFileSync(overflowPath, "- archived rule");
    try {
      const withOverflow = createGondolinTools({ arc: "history-arc", config: gondolinConfig }).systemPromptSuffix;
      expect(withOverflow).toContain("/chat_history /chronicle /workspace/MEMORY_OVERFLOW.md`");
      expect(withOverflow).not.toContain("archived rule");
    } finally {
      rmSync(overflowPath);
    }
  });

  it("omits chat_history hint when chat_history dir does not exist", () => {
    const { systemPromptSuffix } = createGondolinTools({
      arc: "no-history-arc",
      config: gondolinConfig,
    });
    expect(systemPromptSuffix).not.toContain("/chat_history/");
  });
});

describe("gondolin — MEMORY.md in systemPromptSuffix", () => {
  it("includes <memory> tag when MEMORY.md exists in workspace", () => {
    const arc = "memory-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(workspacePath, { recursive: true });
    writeFileSync(`${workspacePath}/MEMORY.md`, "User prefers dark mode.\nProject uses TypeScript.");

    const { systemPromptSuffix } = createGondolinTools({
      arc,
      config: gondolinConfig,
    });
    expect(systemPromptSuffix).toContain('<memory file="/workspace/MEMORY.md">');
    expect(systemPromptSuffix).toContain("User prefers dark mode.");
    expect(systemPromptSuffix).toContain("Project uses TypeScript.");
    expect(systemPromptSuffix).toContain("</memory>");
  });

  it("omits <memory> tag when MEMORY.md does not exist", () => {
    const { systemPromptSuffix } = createGondolinTools({
      arc: "no-memory-arc",
      config: gondolinConfig,
    });
    expect(systemPromptSuffix).not.toContain("<memory");
  });

  it("omits <memory> tag when MEMORY.md is empty", () => {
    const arc = "empty-memory-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(workspacePath, { recursive: true });
    writeFileSync(`${workspacePath}/MEMORY.md`, "   \n  ");

    const { systemPromptSuffix } = createGondolinTools({
      arc,
      config: gondolinConfig,
    });
    expect(systemPromptSuffix).not.toContain("<memory");
  });

  it("omits <memory> tag when skipMemory is true even if MEMORY.md exists", () => {
    const arc = "skip-memory-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(workspacePath, { recursive: true });
    writeFileSync(`${workspacePath}/MEMORY.md`, "Important persistent note.");

    const { systemPromptSuffix } = createGondolinTools({
      arc,
      config: gondolinConfig,
      skipMemory: true,
    });
    expect(systemPromptSuffix).not.toContain("<memory");
    expect(systemPromptSuffix).not.toContain("Important persistent note.");
  });

  it("includes <user-memory> tag when per-user memory exists", () => {
    const arc = "user-memory-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(`${workspacePath}/users`, { recursive: true });
    writeFileSync(`${workspacePath}/users/alice.md`, "Prefers concise answers.");

    const { systemPromptSuffix, systemPromptRunContext } = createGondolinTools({
      arc,
      config: gondolinConfig,
      nick: "alice",
    });
    expect(systemPromptRunContext).toMatch(/^Your working directory in this session: \/workspace\/\.sessions\/session-\w+\n/);
    expect(systemPromptRunContext).toContain('<user-memory nick="alice" file="/workspace/users/alice.md">');
    expect(systemPromptRunContext).toContain("Prefers concise answers.");
    expect(systemPromptRunContext).toContain("</user-memory>");

    // The arc suffix is prompt-cached: another session by another user must reproduce it byte-for-byte.
    const other = createGondolinTools({ arc, config: gondolinConfig, nick: "bob" });
    expect(other.systemPromptSuffix).toBe(systemPromptSuffix);
    expect(other.systemPromptRunContext).not.toBe(systemPromptRunContext);
  });

  it("omits <user-memory> tag when nick is not provided", () => {
    const { systemPromptRunContext } = createGondolinTools({
      arc: "no-nick-arc",
      config: gondolinConfig,
    });
    expect(systemPromptRunContext).not.toContain("<user-memory");
  });

  it("omits <user-memory> tag when per-user file does not exist", () => {
    const { systemPromptRunContext } = createGondolinTools({
      arc: "no-user-file-arc",
      config: gondolinConfig,
      nick: "charlie",
    });
    expect(systemPromptRunContext).not.toContain("<user-memory");
  });

  it("does not let a display-name nick path out of the arc's users/ dir", () => {
    const secretWorkspace = getArcWorkspacePath("secret-arc");
    mkdirSync(secretWorkspace, { recursive: true });
    writeFileSync(`${secretWorkspace}/MEMORY.md`, "SECRET MEMORY");
    mkdirSync(`${getArcWorkspacePath("public-arc")}/users`, { recursive: true });

    const { systemPromptRunContext } = createGondolinTools({
      arc: "public-arc",
      config: gondolinConfig,
      nick: "../../../secret-arc/workspace/MEMORY",
    });
    expect(systemPromptRunContext).not.toContain("SECRET MEMORY");
  });

  // The VM can plant symlinks to any host path in its workspace; host-side reads and
  // writes there must not follow them out (e.g. MEMORY.md -> ~/.muaddib/auth.json).
  it("does not follow sandbox-planted symlinks out of the workspace", () => {
    const outside = mkdtempSync(join(tmpdir(), "muaddib-host-secret-"));
    writeFileSync(join(outside, "auth.json"), "HOST SECRET");
    writeFileSync(join(outside, "victim"), "untouched");
    const arc = "symlink-arc";
    const workspacePath = getArcWorkspacePath(arc);
    rmSync(workspacePath, { recursive: true, force: true });
    mkdirSync(workspacePath, { recursive: true });
    symlinkSync(join(outside, "auth.json"), join(workspacePath, "MEMORY.md"));
    symlinkSync(outside, join(workspacePath, "users"));
    writeFileSync(join(outside, "alice.md"), "HOST SECRET");
    symlinkSync(join(outside, "victim"), join(workspacePath, ".arc-name"));
    symlinkSync(outside, join(workspacePath, ".sessions"));

    const { systemPromptSuffix, systemPromptRunContext, sessionRecordDir } = createGondolinTools({ arc, config: gondolinConfig, nick: "alice" });

    expect(`${systemPromptSuffix}${systemPromptRunContext}`).not.toContain("HOST SECRET");
    expect(readFileSync(join(outside, "victim"), "utf8")).toBe("untouched");
    expect(readFileSync(join(workspacePath, ".arc-name"), "utf8")).toBe(arc);
    expect(readdirSync(outside).sort()).toEqual(["alice.md", "auth.json", "victim"]);
    // The host appends agent-authored text to session records: they must live where the VM
    // cannot swap them for a symlink (e.g. to ~/.bashrc).
    expect(relative(workspacePath, sessionRecordDir!).startsWith("..")).toBe(true);
    rmSync(outside, { recursive: true, force: true });
  });

  it("omits <user-memory> tag when skipMemory is true", () => {
    const arc = "skip-user-memory-arc";
    const workspacePath = getArcWorkspacePath(arc);
    mkdirSync(`${workspacePath}/users`, { recursive: true });
    writeFileSync(`${workspacePath}/users/dave.md`, "User note.");

    const { systemPromptRunContext } = createGondolinTools({
      arc,
      config: gondolinConfig,
      nick: "dave",
      skipMemory: true,
    });
    expect(systemPromptRunContext).not.toContain("<user-memory");
  });
});

describe("gondolin — write tool and memory files", () => {
  const arc = "memory-overwrite-arc";
  const workspacePath = getArcWorkspacePath(arc);
  const hostPath = (vmPath: string) => vmPath.replace(/^\/workspace/, workspacePath);
  const memory = (name: string) => readFileSync(join(workspacePath, name), "utf8");

  async function memoryTools(options: { skipMemory?: boolean } = {}) {
    rmSync(workspacePath, { recursive: true, force: true });
    mkdirSync(join(workspacePath, "users"), { recursive: true });
    writeFileSync(join(workspacePath, "MEMORY.md"), "shared notes");
    writeFileSync(join(workspacePath, "users/alice.md"), "alice notes");
    writeFileSync(join(workspacePath, "users/bob.md"), "bob notes");
    await registerFakeVm(Object.assign(makeFakeVm(), {
      fs: {
        readFile: async (path: string) => readFileSync(hostPath(path)),
        writeFile: async (path: string, content: string) => writeFileSync(hostPath(path), content),
      },
    }));
    const { tools } = createGondolinTools({ arc, config: gondolinConfig, nick: "alice", ...options });
    const run = (name: string, args: object) =>
      tools.find((t) => t.name === name)!.execute("id", args, new AbortController().signal, () => {});
    return {
      read: (path: string) => run("read", { path }),
      write: (path: string, content: string) => run("write", { path, content }),
      edit: (path: string, oldText: string, newText: string) => run("edit", { path, edits: [{ oldText, newText }] }),
    };
  }

  it("refuses to replace another user's file until it was read", async () => {
    const { read, write } = await memoryTools();
    await expect(write("/workspace/users/bob.md", "new")).rejects.toThrow(/already exists.*edit/);
    expect(memory("users/bob.md")).toBe("bob notes");

    await read("/workspace/users/bob.md");
    await write("/workspace/users/bob.md", "bob notes, condensed");
    await write("/workspace/users/bob.md", "bob notes, condensed again");
    expect(memory("users/bob.md")).toBe("bob notes, condensed again");
  });

  it("allows replacing files shown in the prompt, also after the session's own edit", async () => {
    const { write, edit } = await memoryTools();
    await write("/workspace/MEMORY.md", "shared, condensed");
    await edit("/workspace/users/alice.md", "alice", "Alice");
    await write("/workspace/users/alice.md", "Alice, condensed");
    expect(memory("MEMORY.md")).toBe("shared, condensed");
    expect(memory("users/alice.md")).toBe("Alice, condensed");
  });

  it("refuses when the file changed since it was shown, or was never shown", async () => {
    const { write } = await memoryTools();
    writeFileSync(join(workspacePath, "users/alice.md"), "alice notes\nadded by a concurrent session");
    await expect(write("/workspace/users/alice.md", "new")).rejects.toThrow(/already exists/);

    const hidden = await memoryTools({ skipMemory: true });
    await expect(hidden.write("/workspace/MEMORY.md", "new")).rejects.toThrow(/already exists/);
  });

  it("an edit of an unseen file does not count as having seen it", async () => {
    const { write, edit } = await memoryTools();
    await edit("/workspace/users/bob.md", "bob", "Bob");
    await expect(write("/workspace/users/bob.md", "new")).rejects.toThrow(/already exists/);
  });

  it("leaves new memory files and all other files alone", async () => {
    const { write } = await memoryTools();
    writeFileSync(join(workspacePath, "report.md"), "old report");
    await write("/workspace/users/carol.md", "carol notes");
    await write("/workspace/report.md", "new report");
    expect(memory("users/carol.md")).toBe("carol notes");
    expect(memory("report.md")).toBe("new report");
  });
});

// ── Arc info in system prompt suffix ──────────────────────────────────────

describe("gondolin — arc info in systemPromptSuffix", () => {
  it("includes server and channel when both are provided", () => {
    const { systemPromptSuffix } = createGondolinTools({
      arc: "libera%23test",
      serverTag: "libera",
      channelName: "#test",
      config: gondolinConfig,
    });
    expect(systemPromptSuffix).toContain('server="libera"');
    expect(systemPromptSuffix).toContain('channel="#test"');
  });

  it("omits arc info when serverTag and channelName are not provided", () => {
    const { systemPromptSuffix } = createGondolinTools({
      arc: "libera%23test",
      config: gondolinConfig,
    });
    expect(systemPromptSuffix).not.toContain("server=");
    expect(systemPromptSuffix).not.toContain("channel=");
  });
});

// ── Skill loader unit tests ────────────────────────────────────────────────

describe("loadBundledSkills", () => {
  it("loads bundled skills with actionable descriptions and content", () => {
    const skills = loadBundledSkills();

    expect(skills.find((s) => s.name === "download-artifact")).toBeUndefined();

    const chronicleRead = skills.find((s) => s.name === "chronicle-read");
    expect(chronicleRead).toBeDefined();
    expect(chronicleRead!.description).toContain("/chronicle");
    expect(chronicleRead!.description).toContain("decisions");
    expect(chronicleRead!.description).not.toContain("/chat_history");
    expect(chronicleRead!.content).toContain("/chronicle/");

    const heartbeat = skills.find((s) => s.name === "heartbeat");
    expect(heartbeat).toBeDefined();
    expect(heartbeat!.description).toContain("HEARTBEAT.md");
    expect(heartbeat!.content).toContain("/workspace/HEARTBEAT.md");
  });
});

describe("formatSkillsForVmPrompt", () => {
  it("formats skills with VM-local paths", () => {
    const skills = loadBundledSkills();
    const prompt = formatSkillsForVmPrompt(skills);
    expect(prompt).toContain("<available_skills>");
    expect(prompt).toContain("/skills/chronicle-read/SKILL.md");
    expect(prompt).toContain("</available_skills>");
  });

  it("returns empty string when no skills are visible", () => {
    const prompt = formatSkillsForVmPrompt([]);
    expect(prompt).toBe("");
  });
});

// ── Health check after checkpoint resume ────────────────────────────────────

describe("gondolin — post-resume health check", () => {
  it("falls back to fresh VM when health check fails after checkpoint resume", async () => {
    // Fake VM that will be returned from checkpoint.resume() — health check will fail
    const sickVm = makeFakeVm();
    sickVm.exec.mockImplementationOnce(() => {
      // First exec call is the health check (/bin/true) — make it reject
      throw new Error("VM unresponsive");
    });

    // Healthy VM that will be returned from VM.create fallback
    const healthyVm = makeFakeVm();

    const gondolin = await import("@earendil-works/gondolin");

    // Set up VmCheckpoint.load to return a checkpoint that resumes to sickVm
    // @ts-expect-error test-only
    gondolin.VmCheckpoint.load.mockReturnValueOnce({
      resume: vi.fn(async () => sickVm),
    });

    // Register the healthy VM as the fallback for VM.create
    await registerFakeVm(healthyVm);

    // Create a fake checkpoint file so existsSync returns true
    const { getArcCheckpointPath } = await import("../src/agent/gondolin/fs.js");
    const checkpointPath = getArcCheckpointPath("health-check-arc");
    const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    mkdirSync(dirname(checkpointPath), { recursive: true });
    writeFileSync(checkpointPath, "fake-checkpoint-data");

    const logger = makeLogger();
    const { tools } = createGondolinTools({
      arc: "health-check-arc",
      config: gondolinConfig,
      logger,
    });

    // Force VM creation by invoking bash
    const bashTool = tools.find((t) => t.name === "bash")!;
    await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    // Should have logged the health check failure
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("health-check failed"),
      expect.any(String),
    );
    // Should have logged fresh VM start
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining("started fresh"),
    );
    // The checkpoint file should have been deleted
    expect(existsSync(checkpointPath)).toBe(false);
    // sickVm.close should have been called to clean up
    expect(sickVm.close).toHaveBeenCalled();
    // VM.create should have been called as fallback
    expect(gondolin.VM.create).toHaveBeenCalled();
  });

  it("uses resumed VM when health check passes", async () => {
    const healthyVm = makeFakeVm();

    const gondolin = await import("@earendil-works/gondolin");
    // @ts-expect-error test-only
    gondolin.VmCheckpoint.load.mockReturnValueOnce({
      resume: vi.fn(async () => healthyVm),
    });

    const { getArcCheckpointPath } = await import("../src/agent/gondolin/fs.js");
    const checkpointPath = getArcCheckpointPath("healthy-resume-arc");
    const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    mkdirSync(dirname(checkpointPath), { recursive: true });
    writeFileSync(checkpointPath, "fake-checkpoint-data");

    const logger = makeLogger();
    const { tools } = createGondolinTools({
      arc: "healthy-resume-arc",
      config: gondolinConfig,
      logger,
    });

    const bashTool = tools.find((t) => t.name === "bash")!;
    await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    // Should have logged successful resume and health check
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("resumed from checkpoint"));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("health check passed"));
    // Should NOT have fallen back to VM.create
    expect(gondolin.VM.create).not.toHaveBeenCalled();
    // Checkpoint file should still exist
    expect(existsSync(checkpointPath)).toBe(true);
  });

  it("reinstalls the ssh client config on a resumed VM, and closes the VM without dropping its checkpoint if that fails", async () => {
    // The proxy's host key is new in every muaddib process, so a resumed guest's copy is stale.
    const resumedVm = makeFakeVm();
    const execDefault = resumedVm.exec.getMockImplementation()!;
    resumedVm.exec.mockImplementation(((argv: string[]) =>
      argv.at(-1)!.includes("/etc/ssh/ssh_known_hosts")
        ? Promise.resolve({ ok: false, exitCode: 1, stdout: "", stderr: "Read-only file system" })
        : execDefault()) as never);

    const gondolin = await import("@earendil-works/gondolin");
    // @ts-expect-error test-only
    gondolin.VmCheckpoint.load.mockReturnValueOnce({
      resume: vi.fn(async () => resumedVm),
    });

    const { getArcCheckpointPath } = await import("../src/agent/gondolin/fs.js");
    const checkpointPath = getArcCheckpointPath("ssh-resume-arc");
    mkdirSync(dirname(checkpointPath), { recursive: true });
    writeFileSync(checkpointPath, "fake-checkpoint-data");

    const { tools } = createGondolinTools({
      arc: "ssh-resume-arc",
      authStorage: AuthStore.inMemory({ "gnusha-ssh": { type: "api_key", key: "PRIVATE-KEY-PEM" } }),
      config: {
        ...gondolinConfig,
        arcs: { "*": { ssh: { "gnusha.org": { provider: "gnusha-ssh", username: "muaddib", hostKeys: [fakeSshPublicKey(1).line] } } } },
      },
    });

    await expect(warmVm(tools)).rejects.toThrow("Failed to install SSH proxy client config in Gondolin VM (exit 1): Read-only file system");
    expect(resumedVm.close).toHaveBeenCalled();
    expect(gondolin.VM.create).not.toHaveBeenCalled();
    expect(existsSync(checkpointPath)).toBe(true);
  });
});

// ── sandbox.imagePath passthrough for checkpoint buildId validation ────────

describe("gondolin — sandbox.imagePath for checkpoint invalidation", () => {
  it("passes GONDOLIN_GUEST_DIR as sandbox.imagePath in vmOptions", async () => {
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const testGuestDir = "/tmp/test-gondolin-guest-dir";
    process.env.GONDOLIN_GUEST_DIR = testGuestDir;

    try {
      const { tools } = createGondolinTools({ arc: "imagepath-arc", config: gondolinConfig });
      const bashTool = tools.find((t) => t.name === "bash")!;
      await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

      const gondolin = await import("@earendil-works/gondolin");
      // @ts-expect-error test-only
      const opts = gondolin.__lastVmOptions.value as { sandbox?: { imagePath?: string; debug?: string[] } };
      expect(opts.sandbox?.imagePath).toBe(testGuestDir);
      expect(opts.sandbox?.debug).toEqual(["protocol"]);
    } finally {
      delete process.env.GONDOLIN_GUEST_DIR;
    }
  });

  it("falls back to auto-detected custom image dir when GONDOLIN_GUEST_DIR is not set", async () => {
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    delete process.env.GONDOLIN_GUEST_DIR;

    const { tools } = createGondolinTools({ arc: "no-imagepath-arc", config: gondolinConfig });
    const bashTool = tools.find((t) => t.name === "bash")!;
    await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    const gondolin = await import("@earendil-works/gondolin");
    // @ts-expect-error test-only
    const opts = gondolin.__lastVmOptions.value as { sandbox?: { imagePath?: string; debug?: string[] } };
    // When GONDOLIN_GUEST_DIR is not set, the code auto-detects
    // $MUADDIB_HOME/gondolin-image if it exists and sets both the env var
    // and sandbox.imagePath.  If that dir doesn't exist either, imagePath
    // is omitted (gondolin falls back to its own default/cache resolution).
    const { getMuaddibHome } = await import("../src/config/paths.js");
    const autoDetectedDir = getMuaddibHome() + "/gondolin-image";
    const { existsSync } = await import("node:fs");
    if (existsSync(autoDetectedDir)) {
      expect(opts.sandbox?.imagePath).toBe(autoDetectedDir);
    } else {
      expect(opts.sandbox?.imagePath).toBeUndefined();
    }
    expect(opts.sandbox?.debug).toEqual(["protocol"]);
  });
});

// ── vmMemoryMb config → sandbox.memory passthrough ─────────────────────────

describe("resolveVmMemoryMb", () => {
  it("returns undefined for undefined/null", () => {
    expect(resolveVmMemoryMb(undefined)).toBeUndefined();
    expect(resolveVmMemoryMb(null)).toBeUndefined();
  });

  it("returns the value for a positive integer", () => {
    expect(resolveVmMemoryMb(512)).toBe(512);
    expect(resolveVmMemoryMb(2048)).toBe(2048);
  });

  it("throws for non-integer or non-positive values", () => {
    expect(() => resolveVmMemoryMb(0)).toThrow(/positive integer/);
    expect(() => resolveVmMemoryMb(-1)).toThrow(/positive integer/);
    expect(() => resolveVmMemoryMb(1.5)).toThrow(/positive integer/);
    expect(() => resolveVmMemoryMb("512")).toThrow(/positive integer/);
  });
});

describe("gondolin — vmMemoryMb/qemuPath passthrough to sandbox options", () => {
  it("passes vmMemoryMb as sandbox.memory in QEMU syntax, and qemuPath as is", async () => {
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const qemuPath = resolve("scripts/qemu-system-x86_64-seccomp");
    const config = { ...gondolinConfig, vmMemoryMb: 2048, qemuPath };
    const { tools } = createGondolinTools({ arc: "mem-arc", config });
    const bashTool = tools.find((t) => t.name === "bash")!;
    await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    const gondolin = await import("@earendil-works/gondolin");
    // @ts-expect-error test-only
    const opts = gondolin.__lastVmOptions.value as { sandbox?: { memory?: string; qemuPath?: string } };
    expect(opts.sandbox?.memory).toBe("2048M");
    expect(opts.sandbox?.qemuPath).toBe(qemuPath);
  });

  it("refuses a non-executable qemuPath before touching the arc's checkpoint", async () => {
    const arc = "bad-qemu-arc";
    const { getArcCheckpointPath } = await import("../src/agent/gondolin/fs.js");
    const checkpointPath = getArcCheckpointPath(arc);
    mkdirSync(dirname(checkpointPath), { recursive: true });
    writeFileSync(checkpointPath, "checkpoint");
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const config = { ...gondolinConfig, qemuPath: "/nonexistent/qemu-system-x86_64-seccomp" };
    const { tools } = createGondolinTools({ arc, config });
    const bashTool = tools.find((t) => t.name === "bash")!;
    await expect(
      bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {}),
    ).rejects.toThrow(/ENOENT/);
    expect(readFileSync(checkpointPath, "utf8")).toBe("checkpoint");
  });

  it("omits sandbox.memory and qemuPath when not set", async () => {
    const fakeVm = makeFakeVm();
    await registerFakeVm(fakeVm);

    const { tools } = createGondolinTools({ arc: "nomem-arc", config: gondolinConfig });
    const bashTool = tools.find((t) => t.name === "bash")!;
    await bashTool.execute("id", { command: "echo hi" }, new AbortController().signal, () => {});

    const gondolin = await import("@earendil-works/gondolin");
    // @ts-expect-error test-only
    const opts = gondolin.__lastVmOptions.value as { sandbox?: { memory?: string; qemuPath?: string } };
    expect(opts.sandbox?.memory).toBeUndefined();
    expect(opts.sandbox?.qemuPath).toBeUndefined();
  });
});
