/**
 * Gondolin VM lifecycle: cache, concurrency slots, creation, checkpoint,
 * close, process-cleanup handlers, and the operation bridges that adapt
 * pi-coding-agent's Read/Write/Edit/BashOperations to a Gondolin VM.
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";

import type {
  BashOperations,
  EditOperations,
  ReadOperations,
  WriteOperations,
} from "@earendil-works/pi-coding-agent";
import type { GuestTmpfsMounts, VM } from "@earendil-works/gondolin";

import type { AuthStore } from "../../auth/auth-store.js";

import type { GondolinConfig } from "../../config/muaddib-config.js";
import type { Logger } from "../../app/logging.js";
import type { ArcEventsWatcher } from "../../events/watcher.js";
import { loadBundledSkills } from "../skills/load-skills.js";
import { getArcWorkspacePath, getArcCheckpointPath, getArcSessionRecordsDir, createVmMounts, writeContainedFile } from "./fs.js";
import { createVmHttpHooks, createVmSshEgress } from "./network.js";
import { resolveGondolinEnv } from "./env.js";
import { getMuaddibHome } from "../../config/paths.js";

// ── VM cache: one VM per arc ───────────────────────────────────────────────

const vmCache = new Map<string, VM>();
const vmCacheLocks = new Map<string, Promise<VM>>();
/** Active session count per arcId — prevents checkpointing while another session is still running. */
const vmActiveSessions = new Map<string, number>();
/** In-flight checkpoint promise per arcId — prevents concurrent writes to the same .qcow2 file. */
const vmCheckpointInProgress = new Map<string, Promise<void>>();
/** VMs dropped by discardVmIfWedged(); sessions still holding one must fetch a fresh VM. */
const discardedVms = new WeakSet<VM>();

// ── Global QEMU concurrency semaphore ──────────────────────────────────────

/**
 * Current maximum number of simultaneously running arc VMs.
 * Undefined until the first VM is created (limit is taken from the first config seen).
 * All subsequent VM creations must agree with this value — mismatches throw.
 */
let vmSlotLimit: number | undefined = undefined;
/** How many arc VMs are currently running (held slots). */
let vmSlotActive = 0;
/** Resolve callbacks for callers waiting to acquire a slot. */
const vmSlotWaiters: Array<() => void> = [];

export function resolveVmSlotLimit(value: unknown): number {
  if (value === undefined || value === null) return 8;
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new Error(
      `agent.tools.gondolin.maxConcurrentVms must be a positive integer, got ${JSON.stringify(value)}`,
    );
  }
  return value as number;
}

/** Block until a QEMU slot is available, then claim it. */
async function acquireVmSlot(limit: number): Promise<void> {
  if (vmSlotLimit === undefined) {
    vmSlotLimit = limit;
  } else if (vmSlotLimit !== limit) {
    throw new Error(
      `agent.tools.gondolin.maxConcurrentVms conflict: limit is already set to ${vmSlotLimit}, cannot change to ${limit} at runtime`,
    );
  }
  if (vmSlotActive < vmSlotLimit) {
    vmSlotActive++;
    return;
  }
  await new Promise<void>((resolve) => vmSlotWaiters.push(resolve));
  vmSlotActive++;
}

/** Release a previously acquired QEMU slot and wake the next waiter if any. */
function releaseVmSlot(): void {
  vmSlotActive = Math.max(0, vmSlotActive - 1);
  const waiter = vmSlotWaiters.shift();
  if (waiter) waiter();
}

// ── Config helpers ─────────────────────────────────────────────────────────

export type SupportedDnsMode = NonNullable<GondolinConfig["dnsMode"]>;

export function resolveVmMemoryMb(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new Error(
      `agent.tools.gondolin.vmMemoryMb must be a positive integer, got ${JSON.stringify(value)}`,
    );
  }
  return value as number;
}

/**
 * QEMU CPU model for the sandbox VM.  Gondolin defaults to plain "-cpu host"
 * under KVM, which (with kvm_amd/kvm_intel nested=1) exposes SVM/VMX to the
 * guest and thus the host's nested-virt attack surface (historically a rich
 * source of KVM CVEs) to LLM-driven guest root.  The agent never needs nested
 * virtualization, so mask it off.  Mirrors gondolin's own KVM detection; an
 * explicit GONDOLIN_CPU env var still wins.
 */
export function resolveVmCpu(): string | undefined {
  if (process.env.GONDOLIN_CPU?.trim()) return undefined;
  if (process.platform !== "linux" || process.arch !== "x64") return undefined;
  try {
    accessSync("/dev/kvm", fsConstants.R_OK | fsConstants.W_OK);
  } catch {
    return undefined;
  }
  return "host,-svm,-vmx";
}

export function resolveDnsMode(dnsMode: unknown): SupportedDnsMode {
  if (dnsMode === undefined) return "synthetic";
  if (dnsMode === "open" || dnsMode === "synthetic") return dnsMode;
  if (dnsMode === "trusted") {
    throw new Error(
      "agent.tools.gondolin.dnsMode=\"trusted\" is no longer supported; use \"synthetic\" or \"open\"",
    );
  }
  throw new Error(
    `Invalid agent.tools.gondolin.dnsMode: ${JSON.stringify(dnsMode)} (expected "synthetic" or "open")`,
  );
}

// ── Constants ──────────────────────────────────────────────────────────────

/**
 * Maximum bytes forwarded from VM bash output to the upstream bash tool.
 *
 * The upstream pi bash tool (createBashTool) writes full output to a host
 * /tmp/pi-bash-*.log file and appends that path to the response when output
 * exceeds its DEFAULT_MAX_BYTES limit (50 KB).  In Gondolin mode the agent
 * cannot read that host path through the VM's read tool, and exposing it
 * leaks host filesystem details into the agent's context.
 *
 * By capping what we deliver via onData to strictly below 50 KB, we ensure
 * the upstream tool's temp-file branch is never triggered.  When the cap is
 * hit we append a VM-specific truncation notice in place of the host path.
 */
const VM_BASH_OUTPUT_CAP_BYTES = 48 * 1024; // 48 KB — below upstream's 50 KB threshold

const VM_HEALTH_CHECK_TIMEOUT_MS = 20_000;

/**
 * Gondolin's default guest scratch tmpfs set, but size-capped (default: half of
 * guest RAM each).  The guest has no swap, so tmpfs pages are pinned: a /tmp
 * filled with downloads starved a guest into an unrecoverable thrash.  Capped,
 * the writer gets ENOSPC instead.
 */
const GUEST_TMPFS: GuestTmpfsMounts = {
  "/tmp": { size: "25%" },
  "/root": { mode: "0700", size: "10%" },
  "/var/tmp": { size: "10%" },
  "/var/cache": { size: "10%" },
  "/var/log": { size: "5%" },
};

/** Told to the agent when a tool timeout turned out to be a wedged VM. */
const VM_RESTARTED_NOTICE =
  "the sandbox VM stopped responding (most likely out of memory) and was discarded; " +
  "the next command boots it from its last checkpoint, so background processes, /tmp " +
  "and changes outside /workspace since then are gone";

// ── Shell quoting ──────────────────────────────────────────────────────────

export function shQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function rewriteMissingQemuBinaryError(error: unknown): Error | null {
  const code = typeof (error as { code?: unknown })?.code === "string"
    ? (error as { code: string }).code
    : undefined;
  if (code !== "ENOENT") return null;

  const path = typeof (error as { path?: unknown })?.path === "string"
    ? (error as { path: string }).path
    : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const binary = path?.includes("qemu") ? path : message.match(/\b(qemu[\w.-]*)\b/)?.[1];
  if (!binary) return null;

  return new Error(
    `Missing host dependency '${binary}' required by Muaddib's Gondolin sandbox. Install QEMU on the host (Debian/Ubuntu: sudo apt install qemu-system qemu-utils; macOS: brew install qemu) and ensure '${binary}' is on PATH.`,
    { cause: error },
  );
}

function inferDiskFormatFromPath(diskPath: string): "raw" | "qcow2" {
  const lower = diskPath.toLowerCase();
  return lower.endsWith(".qcow2") || lower.endsWith(".qcow") ? "qcow2" : "raw";
}

type QemuImgInfo = Record<string, unknown>;

function qemuImgInfoJson(imagePath: string): QemuImgInfo {
  const raw = execFileSync("qemu-img", ["info", "--output=json", imagePath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(raw) as QemuImgInfo;
}

function extractBackingFilename(info: Record<string, any>): string | null {
  if (typeof info["backing-filename"] === "string") {
    return info["backing-filename"];
  }

  const formatSpecific = info["format-specific"] as { data?: Record<string, unknown> } | undefined;
  if (typeof formatSpecific?.data?.["backing-filename"] === "string") {
    return formatSpecific.data["backing-filename"] as string;
  }

  return null;
}

function resolveQcow2BackingPath(imagePath: string): string | null {
  const backing = extractBackingFilename(qemuImgInfoJson(imagePath));
  if (!backing) return null;
  return isAbsolute(backing) ? resolve(backing) : resolve(dirname(imagePath), backing);
}

/**
 * Read the raw gondolin checkpoint trailer bytes from the end of a qcow2 file.
 *
 * Gondolin appends `[json][8-byte magic "GONDCPT1"][u64be json-length]` after
 * the qcow2 image data.  qemu-img ignores these trailing bytes, but
 * `qemu-img rebase` allocates new clusters at the end of the file and
 * overwrites them.  This helper extracts the full trailer so it can be
 * re-appended after a rebase.
 */
function extractCheckpointTrailerBytes(filePath: string): Buffer | null {
  const MAGIC = Buffer.from("GONDCPT1"); // 8 bytes
  const FOOTER_SIZE = 16; // magic(8) + u64be(8)

  const fd = openSync(filePath, "r");
  try {
    const size = fstatSync(fd).size;
    if (size < FOOTER_SIZE) return null;

    const footer = Buffer.alloc(FOOTER_SIZE);
    readSync(fd, footer, 0, FOOTER_SIZE, size - FOOTER_SIZE);
    if (!footer.subarray(0, 8).equals(MAGIC)) return null;

    const jsonLen = Number(footer.readBigUInt64BE(8));
    const totalTrailerLen = jsonLen + FOOTER_SIZE;
    const trailerStart = size - totalTrailerLen;
    if (trailerStart < 0) return null;

    const trailer = Buffer.alloc(totalTrailerLen);
    readSync(fd, trailer, 0, totalTrailerLen, trailerStart);
    return trailer;
  } finally {
    closeSync(fd);
  }
}

function safeRebaseQcow2InPlace(imagePath: string, backingPath: string): void {
  execFileSync(
    "qemu-img",
    ["rebase", "-F", inferDiskFormatFromPath(backingPath), "-b", backingPath, imagePath],
    { stdio: "ignore" },
  );
}

async function checkpointVmWithOverwriteWorkaround(
  arc: string,
  vm: VM,
  checkpointPath: string,
  logger?: Logger,
): Promise<void> {
  const resolvedCheckpointPath = resolve(checkpointPath);
  const stagingDir = join(dirname(resolvedCheckpointPath), `.checkpoint-staging-${randomUUID().slice(0, 8)}`);
  const stagedCheckpointPath = join(stagingDir, basename(resolvedCheckpointPath));
  const hadExistingCheckpoint = existsSync(resolvedCheckpointPath);

  mkdirSync(stagingDir, { recursive: true });

  let published = false;
  try {
    await vm.checkpoint(stagedCheckpointPath);

    if (hadExistingCheckpoint) {
      const stagedBacking = resolveQcow2BackingPath(stagedCheckpointPath);
      if (stagedBacking === resolvedCheckpointPath) {
        const desiredBacking = resolveQcow2BackingPath(resolvedCheckpointPath);
        if (!desiredBacking) {
          throw new Error(
            `Muaddib checkpoint workaround could not determine the existing checkpoint backing file for ${resolvedCheckpointPath}`,
          );
        }
        logger?.debug(
          `Gondolin checkpoint workaround: rebasing staged checkpoint for arc ${arc} from ${resolvedCheckpointPath} to ${desiredBacking}`,
        );
        // qemu-img rebase allocates new clusters at the end of the file,
        // which overwrites the gondolin checkpoint trailer.  Save it
        // before rebase and re-append afterwards.
        const trailerBytes = extractCheckpointTrailerBytes(stagedCheckpointPath);
        safeRebaseQcow2InPlace(stagedCheckpointPath, desiredBacking);
        if (trailerBytes) {
          writeFileSync(stagedCheckpointPath, trailerBytes, { flag: "a" });
        }
      }
    }

    renameSync(stagedCheckpointPath, resolvedCheckpointPath);
    published = true;
  } finally {
    if (!published) {
      try {
        unlinkSync(stagedCheckpointPath);
      } catch {
        // ignore
      }
    }
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

// ── VM creation ────────────────────────────────────────────────────────────

async function ensureVm(opts: VmSessionOptions): Promise<VM> {
  const { arc, serverTag, channelName, config, authStorage, logger, eventsWatcher } = opts;
  const dnsMode = resolveDnsMode(config.dnsMode);
  const skills = loadBundledSkills();
  const artifactsPath = opts.artifactsPath;
  const artifactsUrl = opts.artifactsUrl;
  // If a checkpoint is in progress for this arc, wait for it to complete before
  // creating or returning a VM.
  const pendingCheckpoint = vmCheckpointInProgress.get(arc);
  if (pendingCheckpoint) {
    await pendingCheckpoint;
  }

  const cached = vmCache.get(arc);
  if (cached) return cached;

  const pending = vmCacheLocks.get(arc);
  if (pending) return pending;

  const createPromise = (async () => {
    if (config.qemuPath) {
      // Checked before resume: any resume failure deletes the arc's checkpoint as stale.
      accessSync(config.qemuPath, fsConstants.X_OK);
    }
    const slotLimit = resolveVmSlotLimit(config.maxConcurrentVms);
    await acquireVmSlot(slotLimit);

    let slotAcquired = true;
    try {
      const { VM: VMClass, VmCheckpoint } = await import("@earendil-works/gondolin");

      if (!process.env.GONDOLIN_GUEST_DIR) {
        const customImageDir = getMuaddibHome() + "/gondolin-image";
        if (existsSync(customImageDir)) {
          process.env.GONDOLIN_GUEST_DIR = customImageDir;
        }
      }

      const workspacePath = getArcWorkspacePath(arc);

      const { plainEnv, secretEnv, sshHosts, urlAllowRegexes } = await resolveGondolinEnv({
        config,
        serverTag,
        channelName,
        authStorage,
      });

      const sshEgress = await createVmSshEgress({ arc, hosts: sshHosts, logger });
      // Checked here rather than left to Gondolin: its rejection would surface from
      // checkpoint.resume() below, which treats any failure as a stale checkpoint and deletes it.
      if (sshEgress && dnsMode !== "synthetic") {
        throw new Error(
          "agent.tools.gondolin ssh hosts require agent.tools.gondolin.dnsMode \"synthetic\" " +
            "(SSH flows are matched to hosts through synthetic DNS)",
        );
      }

      const { httpHooks, env: placeholderEnv, fetch: networkFetch } = await createVmHttpHooks({
        arc,
        blockedCidrs: config.blockedCidrs ?? [],
        ...(artifactsUrl && artifactsPath ? { artifacts: { url: artifactsUrl, path: artifactsPath } } : {}),
        autoApproveRegexes: urlAllowRegexes,
        secrets: secretEnv,
        logger,
      });

      const mounts = await createVmMounts({
        arc,
        workspacePath,
        workspaceSizeMb: config.workspaceSizeMb ?? 4096,
        skills,
        eventsWatcher,
        logger,
      });

      // Forward QEMU serial console output (guest kernel + init messages) to
      // the logger so stuck boots are diagnosable.
      const debugLog: import("@earendil-works/gondolin").DebugLogFn = (component, message) => {
        logger?.debug(`Gondolin VM [${arc}] ${component}: ${message}`);
      };

      const combinedEnv = {
        // NOTE: HOME, PATH, VIRTUAL_ENV are intentionally NOT set here —
        // they are baked into /etc/profile.d/gondolin-image-env.sh by the
        // image build config (scripts/build-gondolin-image.sh), which is
        // sourced after Alpine's /etc/profile PATH clobber.
        ...plainEnv,
        ...placeholderEnv,
      };

      // Resolve the guest image directory so we can pass it explicitly via
      // sandbox.imagePath.  This is required for checkpoint resume: gondolin
      // compares the manifest buildId of the provided imagePath against the
      // checkpoint's stored buildId and throws on mismatch, which lets us
      // detect stale checkpoints and start fresh.  Without imagePath, gondolin
      // falls back to scanning its cache by buildId and may silently resume
      // from an outdated cached image even when the custom image has changed.
      const guestDir = process.env.GONDOLIN_GUEST_DIR;

      const vmOptions: import("@earendil-works/gondolin").VMOptions = {
        vfs: { mounts },
        tmpfs: GUEST_TMPFS,
        fetch: networkFetch,
        httpHooks,
        ...(sshEgress ? { ssh: sshEgress.ssh } : {}),
        ...(Object.keys(combinedEnv).length > 0 ? { env: combinedEnv } : {}),
        dns: { mode: dnsMode },
        sandbox: {
          debug: ["protocol"],
          ...(guestDir ? { imagePath: guestDir } : {}),
          ...(config.qemuPath ? { qemuPath: config.qemuPath } : {}),
          ...(resolveVmCpu() ? { cpu: resolveVmCpu() } : {}),
          ...(resolveVmMemoryMb(config.vmMemoryMb) != null
            ? { memory: `${resolveVmMemoryMb(config.vmMemoryMb)}M` }
            : {}),
        },
        debugLog,
      };

      const checkpointPath = getArcCheckpointPath(arc);
      let vm: import("@earendil-works/gondolin").VM;
      if (existsSync(checkpointPath)) {
        try {
          const checkpoint = VmCheckpoint.load(checkpointPath);
          vm = await checkpoint.resume(vmOptions);
          logger?.info(`Gondolin VM resumed from checkpoint for arc ${arc}: ${checkpointPath}`);
          // Health check: verify the guest is actually responsive after resume.
          await vm.exec(["/bin/true"], { signal: AbortSignal.timeout(VM_HEALTH_CHECK_TIMEOUT_MS) });
          logger?.info(`Gondolin VM health check passed for arc ${arc}`);
        } catch (err) {
          logger?.warn(`Gondolin checkpoint resume/health-check failed for arc ${arc}, deleting checkpoint and starting fresh VM`, String(err));
          try { vm!.close().catch(() => {}); } catch { /* ignore */ }
          try { unlinkSync(checkpointPath); } catch { /* ignore */ }
          vm = await VMClass.create(vmOptions);
          logger?.info(`Gondolin VM started fresh (after checkpoint failure) for arc ${arc}, workspace: ${workspacePath}`);
        }
      } else {
        vm = await VMClass.create(vmOptions);
        logger?.info(`Gondolin VM started for arc ${arc}, workspace: ${workspacePath}`);
      }

      if (sshEgress) {
        // Rewritten on every start: the proxy's host key changes with each muaddib
        // process, while the guest's /etc survives in the checkpoint.
        const installScript = Object.entries(sshEgress.guestFiles)
          .map(([path, content]) =>
            `mkdir -p ${shQuote(posix.dirname(path))} && printf %s ${shQuote(content)} > ${shQuote(path)}`)
          .join(" && ");
        try {
          const r = await vm.exec(["/bin/sh", "-c", installScript], {
            signal: AbortSignal.timeout(VM_HEALTH_CHECK_TIMEOUT_MS),
          });
          if (!r.ok) {
            throw new Error(`Failed to install SSH proxy client config in Gondolin VM (exit ${r.exitCode}): ${r.stderr}`);
          }
        } catch (err) {
          await vm.close();
          throw err;
        }
      }

      vmCache.set(arc, vm);
      slotAcquired = false; // slot is now owned by the VM lifetime, released on checkpoint/close
      return vm;
    } catch (err) {
      const rewrittenError = rewriteMissingQemuBinaryError(err);
      if (rewrittenError) throw rewrittenError;
      throw err;
    } finally {
      if (slotAcquired) {
        releaseVmSlot();
      }
    }
  })();

  vmCacheLocks.set(arc, createPromise);
  try {
    const vm = await createPromise;
    return vm;
  } finally {
    vmCacheLocks.delete(arc);
  }
}

// ── VM operations factories ────────────────────────────────────────────────

/** What the operation factories need from a session (see createVmSession). */
export type VmAccess = Pick<VmSession, "getVm" | "discardIfWedged">;

/** Rejects once `signal` aborts. */
function rejectOnAbort(signal: AbortSignal): Promise<never> {
  const aborted = new Promise<never>((_resolve, reject) => {
    const fail = () => reject(new Error("exec aborted", { cause: signal.reason }));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
  aborted.catch(() => {});
  return aborted;
}

/**
 * Run one non-bash VM operation under a timeout.  If the timeout fires and the
 * VM turns out to be wedged, the error tells the agent that the VM was restarted.
 */
async function runVmOp<T>(
  access: VmAccess,
  opTimeoutMs: number,
  op: (vm: VM, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const vm = await access.getVm();
  const signal = AbortSignal.timeout(opTimeoutMs);
  try {
    // Raced because gondolin's fs.writeFile() ignores its signal once the
    // request is sent, so a wedged guest would never let it settle.
    return await Promise.race([op(vm, signal), rejectOnAbort(signal)]);
  } catch (err) {
    if (signal.aborted && await access.discardIfWedged(vm)) {
      throw new Error(`${err instanceof Error ? err.message : String(err)} (${VM_RESTARTED_NOTICE})`, { cause: err });
    }
    throw err;
  }
}

export function createVmReadOps(access: VmAccess, opTimeoutMs: number, logger?: Logger): ReadOperations {
  return {
    readFile: (absolutePath) =>
      runVmOp(access, opTimeoutMs, (vm, signal) => vm.fs.readFile(absolutePath, { signal })),
    access: (absolutePath) =>
      runVmOp(access, opTimeoutMs, async (vm, signal) => {
        const r = await vm.exec(["/bin/sh", "-lc", `test -r ${shQuote(absolutePath)}`], { signal });
        if (!r.ok) {
          throw new Error(`not readable: ${absolutePath}`);
        }
      }),
    // Timeouts propagate (they may mean the VM was discarded); other failures just mean "not an image".
    detectImageMimeType: (absolutePath) =>
      runVmOp(access, opTimeoutMs, async (vm, signal) => {
        let r;
        try {
          r = await vm.exec(["/bin/sh", "-lc", `file --mime-type -b ${shQuote(absolutePath)}`], { signal });
        } catch (err) {
          if (signal.aborted) throw err;
          logger?.warn(`Gondolin detectImageMimeType: exception for ${absolutePath}`, String(err));
          return null;
        }
        if (!r.ok) {
          logger?.warn(`Gondolin detectImageMimeType: 'file' failed for ${absolutePath} (exit ${r.exitCode}): ${r.stderr}`);
          return null;
        }
        const m = r.stdout.trim();
        const supported = ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(m);
        if (!supported && m.startsWith("image/")) {
          logger?.info(`Gondolin detectImageMimeType: unsupported image MIME type '${m}' for ${absolutePath}`);
        }
        return supported ? m : null;
      }),
  };
}

export function createVmWriteOps(access: VmAccess, opTimeoutMs: number): WriteOperations {
  return {
    writeFile: (absolutePath, content) =>
      runVmOp(access, opTimeoutMs, async (vm, signal) => {
        await vm.exec(["/bin/mkdir", "-p", posix.dirname(absolutePath)], { signal });
        await vm.fs.writeFile(absolutePath, content, { encoding: "utf8", signal });
      }),
    mkdir: (dir) =>
      runVmOp(access, opTimeoutMs, async (vm, signal) => {
        const r = await vm.exec(["/bin/mkdir", "-p", dir], { signal });
        if (!r.ok) {
          throw new Error(`mkdir failed (${r.exitCode}): ${r.stderr}`);
        }
      }),
  };
}

export function createVmEditOps(access: VmAccess, opTimeoutMs: number, logger?: Logger): EditOperations {
  const readOps = createVmReadOps(access, opTimeoutMs, logger);
  const writeOps = createVmWriteOps(access, opTimeoutMs);
  return {
    readFile: readOps.readFile,
    access: readOps.access,
    writeFile: writeOps.writeFile,
  };
}

export function createVmBashOps(
  access: VmAccess,
  defaultTimeoutSeconds: number,
  sessionEnv?: Record<string, string>,
): BashOperations {
  return {
    exec: async (command, cwd, { onData, signal, timeout }) => {
      const vm = await access.getVm();

      const ac = new AbortController();
      const onAbort = () => ac.abort();
      signal?.addEventListener("abort", onAbort, { once: true });

      const effectiveTimeout =
        timeout && timeout > 0
          ? Math.min(timeout, defaultTimeoutSeconds)
          : defaultTimeoutSeconds;

      let timedOut = false;
      const timer =
        effectiveTimeout > 0
          ? setTimeout(() => {
              timedOut = true;
              ac.abort();
            }, effectiveTimeout * 1000)
          : undefined;

      try {
        // HOME, PATH, VIRTUAL_ENV are set by the gondolin image profile.
        const wrappedCommand = command;
        const proc = vm.exec(["/bin/bash", "-lc", wrappedCommand], {
          cwd,
          signal: ac.signal,
          stdout: "pipe",
          stderr: "pipe",
          ...(sessionEnv ? { env: sessionEnv } : {}),
        });

        let totalBytes = 0;
        let capped = false;
        for await (const chunk of proc.output()) {
          if (capped) {
            continue;
          }
          const data = chunk.data;
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
          const newTotal = totalBytes + buf.length;
          if (newTotal > VM_BASH_OUTPUT_CAP_BYTES) {
            const remaining = VM_BASH_OUTPUT_CAP_BYTES - totalBytes;
            if (remaining > 0) {
              onData(buf.subarray(0, remaining));
            }
            onData(
              Buffer.from(
                `\n[output truncated — VM stream capped at ${VM_BASH_OUTPUT_CAP_BYTES / 1024}KB]\n`,
              ),
            );
            capped = true;
          } else {
            totalBytes = newTotal;
            onData(data);
          }
        }

        const r = await proc;
        return { exitCode: r.exitCode };
      } catch (err) {
        if (signal?.aborted) throw new Error("aborted", { cause: err });
        if (timedOut) {
          // The upstream bash tool parses the `timeout:<seconds>` message, so
          // the restart notice travels as output instead.
          if (await access.discardIfWedged(vm)) onData(Buffer.from(`\n[${VM_RESTARTED_NOTICE}]\n`));
          throw new Error(`timeout:${effectiveTimeout}`, { cause: err });
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

// ── Close / checkpoint / cleanup ───────────────────────────────────────────

/** Close all cached VMs. Exported for testing and used by process exit handlers. */
export async function closeAllVms(): Promise<void> {
  const vmCount = vmCache.size;
  const vms = [...vmCache.values()];
  vmCache.clear();
  await Promise.allSettled(vms.map((vm) => vm.close().catch(() => {})));
  for (let i = 0; i < vmCount; i++) {
    releaseVmSlot();
  }
}

/**
 * Called after a VM operation timed out.  A guest that also misses a trivial
 * health check is wedged (e.g. thrashing out of memory) and won't recover, so
 * every later exec would hang too.  Drop and kill it so the arc's next getVm()
 * boots a fresh VM from the last checkpoint.  Returns whether the VM is gone.
 */
async function discardVmIfWedged(arc: string, vm: VM, logger?: Logger): Promise<boolean> {
  if (discardedVms.has(vm)) return true;
  try {
    await vm.exec(["/bin/true"], { signal: AbortSignal.timeout(VM_HEALTH_CHECK_TIMEOUT_MS) });
    return false;
  } catch {
    // unresponsive; discard below
  }
  if (discardedVms.has(vm)) return true; // another session got here first
  if (vmCache.get(arc) !== vm) return false; // not the arc's live VM (cannot happen while a session holds it)
  discardedVms.add(vm);
  vmCache.delete(arc);
  logger?.warn(`Gondolin VM for arc ${arc} failed a health check after an operation timed out; discarding it`);
  try {
    await vm.close();
  } catch (err) {
    logger?.error(`Gondolin VM close failed for arc ${arc}`, String(err));
  } finally {
    releaseVmSlot();
  }
  return true;
}

/** Session working dirs (and their host-side records) kept per arc at checkpoint time. */
const KEPT_SESSIONS = 8;

/** Mirror the guest's session-dir pruning on the host-only record dirs, newest first. */
function pruneSessionRecords(arc: string): void {
  const recordsDir = getArcSessionRecordsDir(arc);
  if (!existsSync(recordsDir)) return;
  const sessions = readdirSync(recordsDir)
    .map((name) => ({ path: join(recordsDir, name), mtimeMs: statSync(join(recordsDir, name)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { path } of sessions.slice(KEPT_SESSIONS)) rmSync(path, { recursive: true, force: true });
}

/** Upper bound on signal-triggered VM shutdown, so a stuck close can't block exit. */
const SHUTDOWN_TIMEOUT_MS = 20_000;

function installProcessCleanupHandlers() {
  let cleanupStarted = false;

  const asyncCleanup = async (signal: NodeJS.Signals) => {
    if (cleanupStarted) {
      // Second signal while shutting down: give up on cleanup and die now.
      process.removeListener("SIGTERM", sigtermHandler);
      process.removeListener("SIGINT", sigintHandler);
      process.kill(process.pid, signal);
      return;
    }
    cleanupStarted = true;
    let timer: NodeJS.Timeout | undefined;
    try {
      // Close cached VMs and let in-flight checkpoints (which own their VM's
      // close) finish; gondolin only deletes the /tmp disk overlay once
      // VM.close() completes.
      await Promise.race([
        Promise.allSettled([closeAllVms(), ...vmCheckpointInProgress.values()]),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            console.error(`Gondolin VM shutdown exceeded ${SHUTDOWN_TIMEOUT_MS}ms on ${signal}; exiting anyway`);
            resolve();
          }, SHUTDOWN_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      process.removeListener("SIGTERM", sigtermHandler);
      process.removeListener("SIGINT", sigintHandler);
      process.kill(process.pid, signal);
    }
  };

  const sigintHandler = () => void asyncCleanup("SIGINT");
  const sigtermHandler = () => void asyncCleanup("SIGTERM");

  process.on("SIGTERM", sigtermHandler);
  process.on("SIGINT", sigintHandler);

  // 'exit' handlers must be synchronous, so VM.close() can't run here (e.g.
  // after an uncaught exception).  Best effort: unlink the ephemeral root-disk
  // overlays gondolin would have deleted on close.  `rootDisk` is a private
  // gondolin field; if its shape changes this silently does nothing.
  process.on("exit", () => {
    for (const vm of vmCache.values()) {
      const disk = (vm as unknown as { rootDisk?: { path?: unknown; deleteOnClose?: unknown } }).rootDisk;
      if (disk?.deleteOnClose === true && typeof disk.path === "string") {
        try {
          rmSync(disk.path, { force: true });
        } catch {
          // ignore
        }
      }
    }
    vmCache.clear();
  });
}

installProcessCleanupHandlers();

/** Register a session as active (prevents checkpoint while running). */
export function registerActiveSession(arc: string): void {
  vmActiveSessions.set(arc, (vmActiveSessions.get(arc) ?? 0) + 1);
}

/**
 * Checkpoint the Gondolin VM for an arc after a session ends.
 *
 * Prunes old session directories in /workspace/.sessions (keeping the 8 most
 * recent; doubling as a health check, so a wedged VM is closed without a
 * checkpoint instead of hanging the arc forever), then
 * stops the VM and persists its disk state to `$MUADDIB_HOME/arcs/<arcId>/checkpoint.qcow2`.
 * The VM is removed from the cache so the next invocation resumes from the checkpoint.
 *
 * This is a no-op if no VM is running for the arc.
 */
export async function checkpointGondolinArc(
  arc: string,
  logger?: Logger,
): Promise<void> {
  const current = vmActiveSessions.get(arc) ?? 0;
  if (current <= 0) {
    logger?.warn(`Gondolin arc ${arc}: checkpointGondolinArc called with no active sessions registered; ignoring`);
    return;
  }
  const remaining = current - 1;
  vmActiveSessions.set(arc, remaining);

  if (remaining > 0) {
    logger?.debug(`Gondolin arc ${arc}: ${remaining} session(s) still active, deferring checkpoint`);
    return;
  }

  vmActiveSessions.delete(arc);
  const vm = vmCache.get(arc);
  if (!vm) return;

  const inFlight = vmCheckpointInProgress.get(arc);
  if (inFlight) {
    logger?.debug(`Gondolin arc ${arc}: checkpoint already in progress, waiting`);
    return inFlight;
  }

  const checkpointPath = getArcCheckpointPath(arc);

  vmCache.delete(arc);

  const checkpointPromise = (async () => {
    try {
      await vm.exec(["/bin/sh", "-c",
        `ls -1dt /workspace/.sessions/session-* 2>/dev/null | tail -n +${KEPT_SESSIONS + 1} | xargs rm -rf`],
        { signal: AbortSignal.timeout(VM_HEALTH_CHECK_TIMEOUT_MS) });
      pruneSessionRecords(arc);
      await checkpointVmWithOverwriteWorkaround(arc, vm, checkpointPath, logger);
      logger?.info(`Gondolin VM checkpointed for arc ${arc}: ${checkpointPath}`);
    } catch (err) {
      const reportedError = rewriteMissingQemuBinaryError(err) ?? err;
      logger?.error(`Gondolin checkpoint failed for arc ${arc}`, String(reportedError));
      await vm.close().catch(() => {});
    } finally {
      vmCheckpointInProgress.delete(arc);
      releaseVmSlot();
    }
  })();

  vmCheckpointInProgress.set(arc, checkpointPromise);
  return checkpointPromise;
}

// ── Exported for testing ───────────────────────────────────────────────────

/** Returns current semaphore state — for tests only. */
export function getVmSlotState(): { active: number; limit: number | undefined; waiters: number } {
  return { active: vmSlotActive, limit: vmSlotLimit, waiters: vmSlotWaiters.length };
}

export function resetGondolinVmCache(): void {
  vmCache.clear();
  vmCacheLocks.clear();
  vmActiveSessions.clear();
  vmCheckpointInProgress.clear();
  vmSlotActive = 0;
  vmSlotLimit = undefined;
  vmSlotWaiters.splice(0);
}

// ── Session VM accessor ─────────────────────────────────────────────────────

export interface VmSessionOptions {
  arc: string;
  serverTag?: string;
  channelName?: string;
  config: GondolinConfig;
  authStorage?: AuthStore;
  artifactsPath?: string;
  artifactsUrl?: string;
  vmOpTimeoutMs: number;
  logger?: Logger;
  eventsWatcher?: ArcEventsWatcher;
}

export interface VmSession {
  getVm: () => Promise<VM>;
  /** After an operation on `vm` timed out: discard the VM if it is wedged (see discardVmIfWedged). */
  discardIfWedged: (vm: VM) => Promise<boolean>;
  /** Session working directory as seen from inside the VM (e.g. `/workspace/.sessions/session-<id>`). */
  sessionDir: string;
  /** Host-only directory for this session's pi-coding-agent conversation records (named like `sessionDir`). */
  sessionRecordDir: string;
}

/**
 * Create a lazy VM accessor for a single session.
 *
 * Ensures the host workspace directory exists, registers the session as active
 * (so checkpoint is deferred), and returns a `getVm()` function that ensures
 * the VM exists (creating it on first call) and creates the session working
 * directory inside the guest.
 */
export function createVmSession(opts: VmSessionOptions): VmSession {
  const { arc, vmOpTimeoutMs, logger } = opts;

  // Validate dnsMode eagerly so invalid config is caught at session creation,
  // not deferred to the first VM operation.
  resolveDnsMode(opts.config.dnsMode);

  // Ensure the workspace directory exists and stamp the arc name into it so
  // external tools (e.g. scripts/gondolin-shell.sh) can identify which arc
  // owns a given workspace ID.
  const workspacePath = getArcWorkspacePath(arc);
  mkdirSync(workspacePath, { recursive: true });
  writeContainedFile(workspacePath, ".arc-name", arc);

  // Register this session immediately so checkpointGondolinArc knows it is
  // active even before the VM has been started or any tool has been called.
  registerActiveSession(arc);

  const sessionSlug = `session-${randomUUID().slice(0, 8)}`;
  const sessionDir = `/workspace/.sessions/${sessionSlug}`;
  const sessionRecordDir = join(getArcSessionRecordsDir(arc), sessionSlug);
  // Eagerly, so the conversation record can be written before the VM has even booted.
  mkdirSync(sessionRecordDir, { recursive: true });

  let vmReady: Promise<VM> | null = null;
  let sessionVm: VM | null = null;

  function getVm(): Promise<VM> {
    if (sessionVm && discardedVms.has(sessionVm)) {
      vmReady = null;
      sessionVm = null;
    }
    if (!vmReady) {
      const ready = ensureVm(opts).then(
        async (vm) => {
          const signal = AbortSignal.timeout(vmOpTimeoutMs);
          try {
            await vm.exec(["/bin/mkdir", "-p", sessionDir], { signal });
          } catch (err) {
            if (signal.aborted && await discardVmIfWedged(arc, vm, logger)) {
              throw new Error(`Gondolin session setup timed out (${VM_RESTARTED_NOTICE})`, { cause: err });
            }
            throw err;
          }
          logger?.info(`Gondolin session dir: ${sessionDir} (arc: ${arc})`);
          sessionVm = vm;
          return vm;
        },
      );
      // A failed setup (e.g. another session discarded the VM meanwhile) must
      // not stick: the next call retries.
      ready.catch(() => {
        if (vmReady === ready) vmReady = null;
      });
      vmReady = ready;
    }
    return vmReady;
  }

  const discardIfWedged = (vm: VM) => discardVmIfWedged(arc, vm, logger);

  return { getVm, discardIfWedged, sessionDir, sessionRecordDir };
}
