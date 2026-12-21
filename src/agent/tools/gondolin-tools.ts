/**
 * Gondolin sandbox tool factory.
 *
 * Provides read/write/edit/bash tools backed by a Gondolin micro-VM instead of
 * the host filesystem.  All VM lifecycle, networking, and filesystem logic lives
 * in `../gondolin/`; this module is the thin public surface that wires them into
 * the pi-coding-agent tool interfaces.
 */

import { existsSync } from "node:fs";
import { join, posix } from "node:path";

import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-coding-agent";

import type { AuthStore } from "../../auth/auth-store.js";

import type { GondolinConfig } from "../../config/muaddib-config.js";
import type { ToolsConfig } from "../../config/muaddib-config.js";
import type { Logger } from "../../app/logging.js";
import type { ArtifactContext, MuaddibTool, ToolSet } from "./types.js";
import {
  createShareArtifactTool,
  createDefaultShareArtifactExecutor,
  type SandboxReadFile,
} from "./artifact.js";
import {
  loadBundledSkills,
  loadWorkspaceSkills,
  formatSkillsForVmPrompt,
} from "../skills/load-skills.js";

import type { ArcEventsWatcher } from "../../events/watcher.js";
import { runWithThreadId } from "../../events/thread-context.js";

import {
  getArcChatHistoryDir,
  getArcWorkspacePath,
  loadArcMemoryFile,
  formatMemoryBlock,
  formatUserMemoryBlock,
  loadArcUserMemoryFile,
  createVmReadOps,
  createVmWriteOps,
  createVmEditOps,
  createVmBashOps,
  checkpointGondolinArc,
  createVmSession,
} from "../gondolin/index.js";
import { resolveSshTargets } from "../gondolin/env.js";
import { readContainedFile } from "../gondolin/fs.js";

// ── Public API ─────────────────────────────────────────────────────────────

export interface GondolinToolsOptions {
  arc: string;
  serverTag?: string;
  channelName?: string;
  config: GondolinConfig;
  authStorage?: AuthStore;
  toolsConfig?: ToolsConfig;
  logger?: Logger;
  eventsWatcher?: ArcEventsWatcher;
  /** When true, omit MEMORY.md from the system prompt suffix (used by !c / noContext). */
  skipMemory?: boolean;
  /** Nick of the user who triggered this session (for per-user memory). */
  nick?: string;
  /** Thread identifier (e.g. Slack thread_ts) — auto-injected into events written to /events/. */
  threadId?: string;
}

/**
 * Create read/write/edit/bash tools backed by a Gondolin VM, plus a dispose
 * callback that must be called (via SessionRunner's onSessionEnd) when the
 * session ends — whether it succeeds or fails.
 *
 * One VM is created (and cached) per arc.  Each call to this function creates
 * a fresh session directory at /workspace/.sessions/session-{id}/ which becomes the default
 * working directory for bash and the base for relative path resolution.
 * The last 8 session dirs are kept across checkpoints so the agent can revisit them.
 */
export function createGondolinTools(options: GondolinToolsOptions): ToolSet {
  const { arc, serverTag, channelName, config, authStorage, toolsConfig, logger, eventsWatcher, skipMemory, nick } = options;

  const bashTimeoutSeconds = config.bashTimeoutSeconds ?? 270;
  const vmOpTimeoutMs = bashTimeoutSeconds * 1000;

  const vmSession = createVmSession({
    arc,
    serverTag,
    channelName,
    config,
    authStorage,
    artifactsPath: toolsConfig?.artifacts?.path,
    artifactsUrl: toolsConfig?.artifacts?.url,
    vmOpTimeoutMs,
    logger,
    eventsWatcher,
  });
  const { sessionDir, sessionRecordDir } = vmSession;

  const memoryGuard = createMemoryOverwriteGuard(arc);
  if (!skipMemory) {
    memoryGuard.noteShown("/workspace/MEMORY.md", loadArcMemoryFile(arc));
    if (nick) memoryGuard.noteShown(`/workspace/users/${nick}.md`, loadArcUserMemoryFile(arc, nick));
  }

  const readOps = createVmReadOps(vmSession, vmOpTimeoutMs, logger);
  const piReadTool = createReadTool(sessionDir, {
    operations: {
      ...readOps,
      readFile: async (path: string) => {
        const content = await readOps.readFile(path);
        memoryGuard.noteShown(path, content.toString("utf8"));
        return content;
      },
    },
  });

  // Wrap write/edit operations so that VFS writes run within the threadId
  // async context.  This lets ArcEventsWatcher auto-populate threadId on
  // event files without the agent having to specify it explicitly.
  const rawWriteOps = createVmWriteOps(vmSession, vmOpTimeoutMs);
  const threadAwareWriteOps = {
    ...rawWriteOps,
    writeFile: async (path: string, content: string) => {
      if (!memoryGuard.isUpToDate(path)) {
        throw new Error(`${path} already exists with content you have not seen (or that changed since); writing it would lose those notes. Read it, then add to it with the edit tool, keeping the notes that are still valid.`);
      }
      await runWithThreadId(options.threadId, () => rawWriteOps.writeFile(path, content));
      memoryGuard.noteShown(path, content);
    },
  };
  const piWriteTool = createWriteTool(sessionDir, { operations: threadAwareWriteOps });

  const rawEditOps = createVmEditOps(vmSession, vmOpTimeoutMs, logger);
  const threadAwareEditOps = {
    ...rawEditOps,
    writeFile: async (path: string, content: string) => {
      const upToDate = memoryGuard.isUpToDate(path);
      await runWithThreadId(options.threadId, () => rawEditOps.writeFile(path, content));
      if (upToDate) memoryGuard.noteShown(path, content);
    },
  };
  const piEditTool = createEditTool(sessionDir, { operations: threadAwareEditOps });

  const piBashTool = createBashTool(sessionDir, { operations: createVmBashOps(vmSession, bashTimeoutSeconds) });

  // share_artifact reads files from the VM and publishes them to the artifact store.
  // Relative paths resolve against the session dir, as for read/write/edit.
  const sandboxReadFile: SandboxReadFile = async (path: string): Promise<Buffer> => {
    const content = await readOps.readFile(posix.resolve(sessionDir, path));
    return Buffer.isBuffer(content) ? content : Buffer.from(content);
  };
  const artifactContext: ArtifactContext = { toolsConfig, logger };
  const shareArtifactExecutor = createDefaultShareArtifactExecutor(artifactContext, sandboxReadFile);
  const shareArtifactTool = createShareArtifactTool({ shareArtifact: shareArtifactExecutor });

  // Quick file tools are "sequential" so a batch mixing them with a file producer
  // (e.g. write + read of the same path) runs in source order instead of racing.
  // pi applies this to the whole batch; bash stays parallel since it can be slow.
  const tools: MuaddibTool[] = [
    { ...piReadTool, persistType: "none", executionMode: "sequential" } as MuaddibTool,
    { ...piWriteTool, persistType: "summary", executionMode: "sequential" } as MuaddibTool,
    { ...piEditTool, persistType: "summary", executionMode: "sequential" } as MuaddibTool,
    { ...piBashTool, persistType: "summary" } as MuaddibTool,
    shareArtifactTool,
  ];

  const sshTargets = resolveSshTargets({ config, serverTag, channelName });
  const systemPromptSuffix = buildSystemPromptSuffix(arc, sshTargets, serverTag, channelName, skipMemory);
  const systemPromptRunContext = buildSystemPromptRunContext(arc, sessionDir, skipMemory, nick);

  const dispose = () => checkpointGondolinArc(arc, logger);

  return { tools, dispose, systemPromptSuffix, systemPromptRunContext, sessionRecordDir };
}

// ── Memory overwrite guard ──────────────────────────────────────────────────

const MEMORY_FILE = /^\/workspace\/(MEMORY(_OVERFLOW)?\.md|users\/[^/]+\.md|skills\/[^/]+\/SKILL\.md)$/;

/**
 * Tracks which memory file contents the agent has been shown, so that the write tool can
 * refuse to replace others. Only MEMORY.md and the current user's file are in the prompt:
 * agents taking a note about someone else used to replace that user's whole file with it,
 * not knowing that it existed.
 */
function createMemoryOverwriteGuard(arc: string) {
  const shown = new Map<string, string>();
  return {
    noteShown(path: string, content: string): void {
      if (MEMORY_FILE.test(path)) shown.set(path, content);
    },
    /** True unless `path` is a memory file with content other than what was last shown. */
    isUpToDate(path: string): boolean {
      if (!MEMORY_FILE.test(path)) return true;
      const current = readContainedFile(getArcWorkspacePath(arc), posix.relative("/workspace", path));
      return !current?.trim() || current === shown.get(path);
    },
  };
}

// ── System prompt construction ──────────────────────────────────────────────

/** Arc workspace context — must stay byte-stable across sessions (prompt-cached). */
function buildSystemPromptSuffix(
  arc: string,
  sshTargets: string[],
  serverTag?: string,
  channelName?: string,
  skipMemory?: boolean,
): string {
  // Without this the agent has no way to tell that ssh works at all: unlike HTTP
  // secrets there is no env var hinting at it, and it holds no key of its own.
  const sshSuffix = sshTargets.length > 0
    ? ` SSH: outbound ssh (incl. git over ssh) works only to ${sshTargets.join(", ")}; authentication is handled outside the sandbox (you hold no key or password, and the login user is fixed). Only \`ssh host command\` works, with stdin/stdout piped through (copy files with e.g. \`ssh host 'cat > file' < file\`); there is no interactive session and no sftp, so plain scp/sftp fail.`
    : "";
  const overflowGrep = existsSync(join(getArcWorkspacePath(arc), "MEMORY_OVERFLOW.md"))
    ? " /workspace/MEMORY_OVERFLOW.md` (the last one archives entries pruned from memory)"
    : "`";
  const recallSuffix = existsSync(getArcChatHistoryDir(arc))
    ? "\n<recall_instructions>Your conversation context and any <context_summary> paragraphs cover only recent history. /chronicle/ has high-level summaries of the past, while /chat_history/ (read-only) has full JSONL logs with every message, [internal monologue] autogenerated tool-call overviews, artifacts created, and costs (`call: agent_run` = your main run incl. its tool turns, not a subagent; `run` = ts of the triggering message) - grep it for specific quotes, artifact URLs, who said what, or what tools were used (e.g. /chat_history/YYYY-MM-DD.jsonl); consider `grep -r ... /chat_history /chronicle" + overflowGrep + ". When asked about past events, facts, or your own actions, or when in doubt about the meaning of a request, silently grep first to get more context.</recall_instructions>"
    : "";

  const skills = loadBundledSkills();
  const { skills: workspaceSkills, diagnostics: skillDiagnostics } = loadWorkspaceSkills(arc);
  const allSkills = [...skills, ...workspaceSkills];
  const skillsSection = formatSkillsForVmPrompt(allSkills, skillDiagnostics);

  const memoryContent = skipMemory ? "" : loadArcMemoryFile(arc);
  const memorySuffix = memoryContent.trim()
    ? `\n${formatMemoryBlock(memoryContent)}`
    : "";

  const arcSuffix =
    serverTag && channelName
      ? ` Arc: server="${serverTag}", channel="${channelName}".`
      : "";

  return (
    "Filesystem: $HOME=/workspace persists across sessions; each session gets its own working directory (last 8 session dirs in /workspace/.sessions/ are kept)." +
    " Environment: Alpine Linux, /workspace/bin is first on $PATH, uv venv is active (always use `uv pip install` + `uv run` instead of raw `pip` etc.)." +
    arcSuffix +
    sshSuffix +
    skillsSection +
    recallSuffix +
    memorySuffix
  );
}

/** Session-specific workspace context, sent after the cached prompt parts. */
function buildSystemPromptRunContext(
  arc: string,
  sessionDir: string,
  skipMemory?: boolean,
  nick?: string,
): string {
  const userMemoryContent = (skipMemory || !nick) ? "" : loadArcUserMemoryFile(arc, nick);
  const userMemory = nick && userMemoryContent.trim()
    ? formatUserMemoryBlock(nick, userMemoryContent)
    : "(per-user memories belong in /workspace/users/<nick>.md)";
  return `Your working directory in this session: ${sessionDir}\n${userMemory}`;
}
