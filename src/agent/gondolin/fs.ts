/**
 * Arc-path helpers and VM mount construction.
 *
 * Groups all filesystem-layout knowledge (where arcs, workspaces, checkpoints,
 * chronicle, chat-history and events live) and the logic that assembles the
 * VFS mount table handed to Gondolin's VM constructor.
 */

import {
  closeSync, constants, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readlinkSync,
  realpathSync, unlinkSync, writeSync,
} from "node:fs";
import { join, sep } from "node:path";

import type { VirtualProvider } from "@earendil-works/gondolin";

import { getMuaddibHome } from "../../config/paths.js";
import type { Logger } from "../../app/logging.js";
import type { ArcEventsWatcher } from "../../events/watcher.js";
import { SizeLimitProvider } from "./fs/size-limit-provider.js";
import { NotifyingProvider } from "./fs/notifying-provider.js";
import type { LoadedSkill } from "../skills/load-skills.js";

/** VM-internal mount point for bundled skills. */
export const VM_SKILLS_BASE = "/skills";

/** VM-internal path for workspace skills (inside the /workspace RealFS mount). */
export const VM_WORKSPACE_SKILLS_BASE = "/workspace/skills";

// ── Arc ID / workspace path / checkpoint path ──────────────────────────────
// Arc IDs are already filesystem-safe (percent-encoded at construction in
// buildArc).  No further normalisation needed here.

export function getArcWorkspacePath(arc: string): string {
  return join(getMuaddibHome(), "arcs", arc, "workspace");
}

/** Checkpoint file lives *outside* the VFS-mounted workspace so the VM cannot tamper with it. */
export function getArcCheckpointPath(arc: string): string {
  return join(getMuaddibHome(), "arcs", arc, "checkpoint.qcow2");
}

export function getArcChronicleDir(arc: string): string {
  return join(getMuaddibHome(), "arcs", arc, "chronicle");
}

export function getArcChatHistoryDir(arc: string): string {
  return join(getMuaddibHome(), "arcs", arc, "chat_history");
}

export function getArcEventsDir(arc: string): string {
  return join(getMuaddibHome(), "arcs", arc, "events");
}

/**
 * Session conversation records live *outside* the VM-writable workspace: the host appends
 * agent-authored text to them, so a record the VM could replace with a symlink (say, to
 * ~/.bashrc) would let it write anywhere the operator can.
 */
export function getArcSessionRecordsDir(arc: string): string {
  return join(getMuaddibHome(), "arcs", arc, "session-records");
}

/**
 * Best-effort read of `/workspace/MEMORY.md` for the given arc.
 * Returns the file content, or `""` if the file is absent or unreadable.
 */
export function loadArcMemoryFile(arc: string): string {
  return readContainedFile(getArcWorkspacePath(arc), "MEMORY.md") ?? "";
}

/**
 * Best-effort read of `/workspace/users/<nick>.md` for the given arc and user.
 * Returns the file content, or `""` if the file is absent or unreadable.
 */
export function loadArcUserMemoryFile(arc: string, nick: string): string {
  // Discord/Slack display names may contain "/", which must not path out of users/.
  if (nick.includes("/")) return "";
  return readContainedFile(getArcWorkspacePath(arc), join("users", `${nick}.md`)) ?? "";
}

// ── Host-side access to VM-writable trees ──────────────────────────────────
//
// The sandbox can create symlinks to any host path in its workspace and /events (e.g. a
// venv's `python -> /usr/bin/python`), and this process runs with the operator's rights.
// Host code reading or writing those trees must therefore never follow a link out of them,
// or `ln -s ~/.muaddib/auth.json /workspace/MEMORY.md` puts every API key in the prompt.
// Containment is checked on the opened descriptor, so swapping a link in afterwards is moot.

const NO_FOLLOW = constants.O_NOFOLLOW | constants.O_NONBLOCK;

function isOpenedWithin(fd: number, root: string): boolean {
  const realRoot = realpathSync(root);
  const opened = readlinkSync(`/proc/self/fd/${fd}`);
  return fstatSync(fd).isFile() && (opened === realRoot || opened.startsWith(realRoot + sep));
}

/**
 * Read `root/relativePath` as UTF-8 unless it is absent, not a regular file, a symlink,
 * or (through a symlinked parent) outside `root`; then `null`.
 */
export function readContainedFile(root: string, relativePath: string): string | null {
  let fd: number;
  try {
    fd = openSync(join(root, relativePath), constants.O_RDONLY | NO_FOLLOW);
  } catch {
    return null;
  }
  try {
    return isOpenedWithin(fd, root) ? readFileSync(fd, "utf8") : null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Replace the contents of `root/relativePath` without following a planted symlink: a link
 * in its place is removed first. Throws if the target is not a regular file inside `root`.
 */
export function writeContainedFile(root: string, relativePath: string, data: string): void {
  const path = join(root, relativePath);
  const open = () => openSync(path, constants.O_WRONLY | constants.O_CREAT | NO_FOLLOW, 0o644);
  let fd: number;
  try {
    fd = open();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ELOOP") throw error;
    unlinkSync(path);
    fd = open();
  }
  try {
    if (!isOpenedWithin(fd, root)) throw new Error(`Refusing to write ${path}: not a regular file inside ${root}`);
    ftruncateSync(fd);
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

/** How MEMORY.md content is shown to the agent (system prompt, memory update). */
export function formatMemoryBlock(content: string): string {
  return `<memory file="/workspace/MEMORY.md">\n${content}\n</memory>`;
}

/** How `/workspace/users/<nick>.md` content is shown to the agent (system prompt, memory update). */
export function formatUserMemoryBlock(nick: string, content: string): string {
  return `<user-memory nick="${nick}" file="/workspace/users/${nick}.md">\n${content}\n</user-memory>`;
}

// ── VM mount table ─────────────────────────────────────────────────────────

export interface CreateVmMountsOptions {
  arc: string;
  workspacePath: string;
  workspaceSizeMb: number;
  skills: LoadedSkill[];
  eventsWatcher?: ArcEventsWatcher;
  logger?: Logger;
}

/**
 * Build the VFS `mounts` record that Gondolin's VMOptions expects.
 *
 * Dynamically imports Gondolin providers (RealFSProvider, ReadonlyProvider,
 * MemoryProvider) so the rest of the codebase can remain free of a hard
 * dependency on the Gondolin package at import time.
 */
export async function createVmMounts(
  opts: CreateVmMountsOptions,
): Promise<Record<string, VirtualProvider>> {
  const {
    RealFSProvider,
    ReadonlyProvider,
    MemoryProvider: MemProviderClass,
  } = await import("@earendil-works/gondolin");

  const workspaceLimitBytes = opts.workspaceSizeMb * 1024 * 1024;
  const mounts: Record<string, VirtualProvider> = {
    "/workspace": new SizeLimitProvider(
      new RealFSProvider(opts.workspacePath), workspaceLimitBytes, opts.workspacePath),
  };

  if (opts.skills.length > 0) {
    const skillsFs = new MemProviderClass();
    for (const skill of opts.skills) {
      skillsFs.mkdirSync(`${skill.name}`, { recursive: true });
      skillsFs.writeFileSync!(`${skill.name}/SKILL.md`, skill.content, { encoding: "utf8" });
    }
    skillsFs.setReadOnly();
    mounts[VM_SKILLS_BASE] = skillsFs;
  }

  const chronicleDir = getArcChronicleDir(opts.arc);
  if (existsSync(chronicleDir)) {
    mounts["/chronicle"] = new ReadonlyProvider(new RealFSProvider(chronicleDir));
  }

  const chatHistoryDir = getArcChatHistoryDir(opts.arc);
  if (existsSync(chatHistoryDir)) {
    mounts["/chat_history"] = new ReadonlyProvider(new RealFSProvider(chatHistoryDir));
  }

  // Mount /events/ for arc event scheduling (one-shot and cron jobs).
  const eventsDir = getArcEventsDir(opts.arc);
  mkdirSync(eventsDir, { recursive: true });
  const EVENTS_QUOTA_BYTES = 1 * 1024 * 1024; // 1 MB
  const eventsBackend = new NotifyingProvider(
    new RealFSProvider(eventsDir),
    (name) => opts.eventsWatcher?.onFileWritten(opts.arc, name),
    (name) => opts.eventsWatcher?.onFileDeleted(opts.arc, name),
  );
  mounts["/events"] = new SizeLimitProvider(eventsBackend, EVENTS_QUOTA_BYTES, eventsDir);

  return mounts;
}
