/**
 * Room message handler — session lifecycle coordinator.
 *
 * Maintains a map of active agent sessions keyed by (arc, nick, thread).
 * When a message arrives for a key with an active session, it steers
 * the running agent via agent.steer(). Otherwise, a new session is created.
 *
 * Delegates execution to CommandExecutor and proactive interjection to ProactiveRunner.
 */

import { randomBytes } from "node:crypto";

import type { Agent } from "@earendil-works/pi-agent-core";
import { CommandResolver } from "./resolver.js";
import { buildProactiveConfig, ProactiveRunner } from "./proactive.js";
import {
  CommandExecutor,
  type CommandExecutorOverrides,
  type CommandExecutorLogger,
  type SendResponse,
} from "./command-executor.js";
import type { ChatHistoryStore } from "../../history/chat-history-store.js";
import { buildSteeredPassiveMessage, replaceMentionedContent, type RoomMessage } from "../message.js";
import type { MuaddibRuntime } from "../../runtime.js";
import type {
  NetworkAccessApprover,
  NetworkAccessApprovalRequest,
  NetworkAccessApprovalResult,
} from "../../agent/network-boundary.js";
import { formatUtcTime } from "../../utils/index.js";
import { adoptRenamedUserArc, parseSetKeyArgs } from "../../cost/user-key-store.js";
import { UserCostLedger } from "../../cost/user-cost-ledger.js";

// Re-export types that external consumers depend on
export type {
  CommandRunnerFactory,
  CommandRunnerFactoryInput,
  CommandRateLimiter,
  CommandExecutorOverrides,
  SendResponse,
  SendResponseOptions,
  SendResult,
} from "./command-executor.js";

/** Key for session isolation: arc + user (or arc + thread for threaded messages). */
function sessionKey(message: RoomMessage): string {
  const arc = message.arc;
  if (message.threadId) {
    return `${arc}\0*\0${message.threadId}`;
  }
  // A private conversation has one session, whoever speaks in it: in a DM that changes
  // nothing, but the ipc room has a second speaker (pi-super's voice) whose passive lines
  // must join the user's session, not miss it.
  if (message.isPrivate) {
    return `${arc}\0*\0`;
  }
  // Display names are not unique on Discord/Slack: key on the platform user ID there.
  return `${arc}\0${message.userId ?? message.nick.toLowerCase()}\0`;
}

type ApprovalCommandAction = "approve" | "deny";

interface PendingNetworkApproval {
  id: string;
  arc: string;
  threadId?: string;
  canonicalUrl: string;
  resolve: (result: NetworkAccessApprovalResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

function parseApprovalCommand(content: string):
  | { action: ApprovalCommandAction; id: string }
  | { action: ApprovalCommandAction; error: string }
  | null {
  const trimmed = content.trim();
  const match = trimmed.match(/^!(approve|deny)\b/iu);
  if (!match) {
    return null;
  }

  const action = match[1].toLowerCase() as ApprovalCommandAction;
  const parts = trimmed.split(/\s+/u);
  if (parts.length !== 2 || parts[1].length === 0) {
    return { action, error: `Usage: !${action} <id>` };
  }

  return { action, id: parts[1] };
}

function isSameApprovalScope(pending: PendingNetworkApproval, message: RoomMessage): boolean {
  return pending.arc === message.arc && (pending.threadId ?? null) === (message.threadId ?? null);
}

/**
 * Shared room message handling path with proactive interjection support.
 *
 * Active agent sessions are tracked in a map. Messages arriving for a key
 * with a running session are steered into the agent via agent.steer().
 * The session is removed from the map when execution completes.
 */
export class RoomMessageHandler {
  readonly resolver: CommandResolver;
  private readonly executor: CommandExecutor;
  private readonly proactiveRunner: ProactiveRunner | null;
  private readonly history: ChatHistoryStore;
  private readonly logger: CommandExecutorLogger;
  private readonly overrideNetworkAccessApprover?: NetworkAccessApprover;
  private readonly muaddibHome: string;

  /** Active steering functions keyed by session key, with the session's resolved mode. */
  private readonly activeSteers = new Map<string, { steer: (message: RoomMessage) => void; modeKey: string | null; onSteered?: () => void }>();
  private readonly pendingNetworkApprovals = new Map<string, PendingNetworkApproval>();

  constructor(
    runtime: MuaddibRuntime,
    roomName: string,
    overrides?: CommandExecutorOverrides,
  ) {
    this.executor = new CommandExecutor(runtime, roomName, overrides);
    this.resolver = this.executor.resolver;
    this.history = runtime.history;
    this.logger = runtime.logger.getLogger(`muaddib.rooms.command.${roomName}`);
    this.overrideNetworkAccessApprover = runtime.networkAccessApprover;
    this.muaddibHome = runtime.muaddibHome;

    // Proactive interjection setup
    const roomConfig = runtime.config.getRoomConfig(roomName);
    const proactiveConfig = buildProactiveConfig(roomConfig.proactive, roomConfig.command!);

    if (proactiveConfig) {
      this.proactiveRunner = new ProactiveRunner({
        config: proactiveConfig,
        runtime,
        executor: this.executor,
        resolver: this.resolver,
        logger: this.logger,
        userCostLedger: new UserCostLedger(runtime.muaddibHome),
      });
    } else {
      this.proactiveRunner = null;
    }
  }

  /** Cancel all proactive sessions. Safe to call multiple times. */
  cancelProactive(): void {
    this.proactiveRunner?.cancelAll();
  }

  /** Execute an event-triggered command with quiet output, bypassing steering. */
  async executeEvent(
    message: RoomMessage,
    sendResponse: SendResponse,
  ): Promise<void> {
    await this.executor.executeEvent(message, sendResponse);
  }

  async handleIncomingMessage(
    message: RoomMessage,
    options?: {
      sendResponse?: SendResponse;
      onSteered?: () => void;
      /** User-facing generation and delivery finished; housekeeping may still be running. */
      onResponseComplete?: () => Promise<void>;
      /**
       * The message has found its place: persisted, and steered into or registered as the
       * arc's active session (or handled one-shot). A message handed in after this point is
       * ordered after this one — in history and as a steer into its session.
       */
      onRouted?: () => void;
    },
  ): Promise<void> {
    let routed = false;
    const markRouted = (): void => {
      if (routed) return;
      routed = true;
      options?.onRouted?.();
    };
    try {
      await this.routeIncomingMessage(message, options, markRouted);
    } finally {
      markRouted();
    }
  }

  private async routeIncomingMessage(
    message: RoomMessage,
    options: { sendResponse?: SendResponse; onSteered?: () => void; onResponseComplete?: () => Promise<void> } | undefined,
    markRouted: () => void,
  ): Promise<void> {
    message = this.sanitizeSensitiveCommandMessage(message);
    adoptRenamedUserArc(this.muaddibHome, message);
    const sendResponse: SendResponse = options?.sendResponse ?? (async () => {});
    if (await this.tryHandleApprovalCommand(message, sendResponse)) {
      return;
    }

    // ── Reject direct commands from untrusted users when an allowlist is active ──
    if (message.isDirect && message.trusted === false) {
      this.logger.info(
        "Rejecting direct message from untrusted user",
        `arc=${message.arc}`,
        `nick=${message.nick}`,
      );
      await sendResponse(`${message.nick}: Sorry, only whitelisted users can interact with me.`);
      return;
    }

    const key = sessionKey(message);

    // ── Active session steering fast-path ──
    // Check for an active session BEFORE the async addMessage call.  Without
    // this, the addMessage await creates a gap during which the session can
    // complete and remove itself from activeSteers, causing later routing to
    // miss it.
    const existingEntry = this.activeSteers.get(key);
    let breakingActiveSession = false;

    if (existingEntry) {
      if (!message.isDirect || !this.resolver.shouldBreakActiveSession(message)) {
        // Warn when an explicitly !-prefixed command is steered into a session
        // running in a different mode (the mode token is effectively ignored).
        this.warnOnModeMismatch(message, existingEntry.modeKey, sendResponse);

        // Regular follow-up (mode tokens, plain messages, passives) — steer
        // into the active session without blocking on history persistence.
        // Break the SESSION's edit chain (not the incoming message's) so the
        // next response starts a new platform message.
        existingEntry.onSteered?.();
        existingEntry.steer(message);
        this.history.addMessage(message).catch((err) => {
          this.logger.error("Failed to persist steered message to history", String(err));
        });
        markRouted();
        return;
      }

      // Session-breaking signal (!c, @model, !h, parse error) — execute as
      // a one-shot command without touching activeSteers.  The old session
      // keeps its entry and continues receiving steered messages.
      breakingActiveSession = true;
      this.logger.debug(
        "Breaking out of active session",
        `arc=${message.arc}`,
        `nick=${message.nick}`,
      );
    }

    // ── Route: passive vs direct ──
    // Passive messages are persisted WITHOUT selfRun so that
    // annotateInFlightTriggers doesn't permanently tag them as "in progress"
    // when the bot decides not to respond (the common case for ambient chatter).
    if (!message.isDirect) {
      await this.history.addMessage(message);
      markRouted();
      this.logger.debug(
        "Handling passive message",
        `arc=${message.arc}`,
        `nick=${message.nick}`,
      );
      await this.handlePassiveMessage(message, sendResponse);
      return;
    }

    // ── Persist trigger message (direct commands only) ──
    const triggerTs = await this.history.addMessage(message, { selfRun: true });

    this.logger.debug(
      "Handling direct command",
      `arc=${message.arc}`,
      `nick=${message.nick}`,
    );

    try {
      // One-shot execute (no steering registration) for:
      // - Break-out messages from an active session (!c, @model, !h, parse errors)
      // - Messages that bypass steering on their own (help, parse errors,
      //   no-context, non-steering modes/channel policies)
      const networkAccessApprover = this.createNetworkAccessApprover(message, sendResponse);

      if (breakingActiveSession || this.resolver.shouldBypassSteering(message)) {
        markRouted();
        await this.executor.execute(message, triggerTs, sendResponse, {
          networkAccessApprover,
          onResponseComplete: options?.onResponseComplete,
        });
        return;
      }

      await this.handleCommandMessage(message, triggerTs, sendResponse, networkAccessApprover, options?.onSteered, options?.onResponseComplete, markRouted);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error("Agent execution failed", `nick=${message.nick}`, `error=${errorMsg}`);
      await sendResponse(errorMsg).catch((sendErr) => {
        this.logger.error("Failed to send error reply to room", sendErr);
      });
      throw error;
    }
  }

  // ── Session lifecycle: commands ──

  private async handleCommandMessage(
    message: RoomMessage,
    triggerTs: string,
    sendResponse: SendResponse,
    networkAccessApprover: NetworkAccessApprover,
    onSteered?: () => void,
    onResponseComplete?: () => Promise<void>,
    onRegistered?: () => void,
  ): Promise<void> {
    const key = sessionKey(message);

    // Resolve the mode for this session so we can detect cross-mode steering.
    const parsed = this.resolver.parsePrefix(message.content);
    let sessionModeKey: string | null = null;
    if (parsed.modeToken && !parsed.error && this.resolver.triggerToMode[parsed.modeToken]) {
      const { modeKey } = this.resolver.runtimeForTrigger(parsed.modeToken);
      sessionModeKey = modeKey;
    }

    // Register a buffering steer function immediately so messages arriving
    // before the agent is created are captured and flushed once it's ready.
    const pending: RoomMessage[] = [];
    this.activeSteers.set(key, { steer: (msg) => { pending.push(msg); }, modeKey: sessionModeKey, onSteered });
    onRegistered?.();

    // Boxed so TS control-flow narrowing doesn't collapse to `never` in finally.
    const unsubRef: { fn: (() => void) | null } = { fn: null };

    try {
      await this.executor.execute(message, triggerTs, sendResponse, {
        networkAccessApprover,
        onResponseComplete,
        onAgentCreated: (agent) => {
          // Flush buffered messages, then swap to direct steering.
          for (const buffered of pending) {
            this.steerAgent(agent, buffered);
          }
          pending.length = 0;
          this.activeSteers.set(key, { steer: (msg) => { this.steerAgent(agent, msg); }, modeKey: sessionModeKey, onSteered });

          // Stop accepting steers once the agent has terminated; late
          // arrivals fall through to new-session routing.
          const unsubscribe = agent.subscribe((event) => {
            if (event.type !== "agent_end") return;
            this.activeSteers.delete(key);
            unsubscribe();
            unsubRef.fn = null;
          });
          unsubRef.fn = unsubscribe;
        },
      });
    } finally {
      // Safety fallback for paths where agent_end never fires (e.g. execute throws
      // before the agent is created).
      unsubRef.fn?.();
      this.activeSteers.delete(key);
    }
  }

  private steerAgent(agent: Agent, message: RoomMessage): void {
    const ts = formatUtcTime().slice(-5);
    const nickContent = message.trusted === false
      ? `[UNTRUSTED] <${message.nick}> ${message.content}[/UNTRUSTED]`
      : `<${message.nick}> ${message.content}`;
    const baseText = `[${ts}] ${nickContent}`;

    // Direct messages (in-channel mentions, DMs) are user follow-ups — steer
    // them verbatim as a regular user message. Passive/background messages are
    // queued as a custom AgentMessage that gets the "do not derail" wrapping
    // rendered at LLM-call time, where the actual predecessor (assistant text
    // vs toolResult) determines the variant.
    if (message.isDirect) {
      agent.steer({
        role: "user",
        content: [{ type: "text", text: baseText }],
        timestamp: Date.now(),
      });
    } else {
      agent.steer(buildSteeredPassiveMessage(baseText));
    }
    this.logger.info(
      "Steered message into active session",
      `arc=${message.arc}`,
      `nick=${message.nick}`,
      `content=${message.content}`,
    );
  }

  /**
   * Send a user-visible warning when a message with an explicit !-prefixed
   * mode token is steered into a session running in a different mode.
   * The mode token is effectively ignored and the user should know.
   */
  private warnOnModeMismatch(message: RoomMessage, sessionModeKey: string | null, sendResponse: SendResponse): void {
    const parsed = this.resolver.parsePrefix(message.content);
    if (!parsed.modeToken || parsed.error || !this.resolver.triggerToMode[parsed.modeToken]) return;

    const incomingModeKey = this.resolver.runtimeForTrigger(parsed.modeToken).modeKey;
    if (incomingModeKey === sessionModeKey) return;

    const warning = `${message.nick}: (warning: ${parsed.modeToken} ignored, follow-up steered into active ${sessionModeKey ?? "unknown"} session. !c / @-model would start a new session.)`;
    sendResponse(warning).catch((err) => {
      this.logger.error("Failed to send cross-mode steering warning", String(err));
    });
  }

  private sanitizeSensitiveCommandMessage(message: RoomMessage): RoomMessage {
    const parsed = this.resolver.parsePrefix(message.content);
    if (parsed.modeToken !== "!setkey") {
      return message;
    }

    const parsedArgs = parseSetKeyArgs(parsed.queryText);
    if (!parsedArgs?.key) {
      return message;
    }

    // parsePrefix joins tokens with single spaces, so queryText may not occur
    // verbatim in content (double spaces, tabs, newlines) - redact everything
    // after the provider token instead, and fail closed if that doesn't match.
    const keepPrefix = message.content.match(/^([\s\S]*?!setkey\s+\S+)\s/);
    const sanitizedContent = keepPrefix
      ? `${keepPrefix[1]} [redacted]`
      : `!setkey ${parsedArgs.provider} [redacted]`;
    const sanitizedOriginalContent = message.originalContent
      ? replaceMentionedContent(message, sanitizedContent)
      : undefined;

    return {
      ...message,
      content: sanitizedContent,
      originalContent: sanitizedOriginalContent,
      secrets: {
        ...(message.secrets ?? {}),
        setkeyKey: parsedArgs.key,
      },
    };
  }

  private createNetworkAccessApprover(
    message: RoomMessage,
    sendResponse: SendResponse,
  ): NetworkAccessApprover {
    return async (request) => {
      if (this.overrideNetworkAccessApprover) {
        return await this.overrideNetworkAccessApprover(request);
      }

      const id = this.generateApprovalId();
      const approval = new Promise<NetworkAccessApprovalResult>((resolve) => {
        const timer = setTimeout(() => {
          if (this.pendingNetworkApprovals.delete(id)) {
            resolve({
              approved: false,
              message: `Network access request ${id} for ${request.canonicalUrl} timed out.`,
            });
          }
        }, 270_000); // Match Gondolin bashTimeoutSeconds default — just under Anthropic's 5-min cache expiry.

        this.pendingNetworkApprovals.set(id, {
          id,
          arc: request.arc,
          threadId: message.threadId,
          canonicalUrl: request.canonicalUrl,
          resolve,
          timer,
        });
      });

      try {
        await sendResponse(this.buildApprovalRequestMessage(id, request), { forceNewMessage: true });
      } catch (error) {
        const entry = this.pendingNetworkApprovals.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pendingNetworkApprovals.delete(id);
        }
        throw error;
      }

      return await approval;
    };
  }

  private async tryHandleApprovalCommand(
    message: RoomMessage,
    sendResponse: SendResponse,
  ): Promise<boolean> {
    const parsed = parseApprovalCommand(message.content);
    if (!parsed) {
      return false;
    }

    if ("error" in parsed) {
      await sendResponse(`${message.nick}: ${parsed.error}`);
      return true;
    }

    const pending = this.pendingNetworkApprovals.get(parsed.id);
    if (!pending) {
      await sendResponse(`${message.nick}: No pending network access request ${parsed.id}.`);
      return true;
    }

    if (!isSameApprovalScope(pending, message)) {
      await sendResponse(`${message.nick}: Network access request ${parsed.id} is pending in a different room or thread.`);
      return true;
    }

    if (message.trusted === false) {
      await sendResponse(`${message.nick}: Only trusted users may approve or deny network access requests.`);
      return true;
    }

    const approved = parsed.action === "approve";
    clearTimeout(pending.timer);
    this.pendingNetworkApprovals.delete(parsed.id);
    await sendResponse(
      `${message.nick}: ${approved ? "approved" : "denied"} network access request ${parsed.id} for ${pending.canonicalUrl}.`,
    ).catch((error) => {
      this.logger.error("Failed to send network approval resolution", String(error));
    });
    pending.resolve({
      approved,
      message: approved
        ? `Network access approved for ${pending.canonicalUrl}.`
        : `Network access denied for ${pending.canonicalUrl}.`,
    });
    return true;
  }

  private generateApprovalId(): string {
    for (;;) {
      const id = randomBytes(4).toString("hex");
      if (!this.pendingNetworkApprovals.has(id)) {
        return id;
      }
    }
  }

  private buildApprovalRequestMessage(id: string, request: NetworkAccessApprovalRequest): string {
    const reasonSuffix = request.reason ? ` Reason: ${request.reason}` : "";
    return `Network access request ${id} for ${request.canonicalUrl}.${reasonSuffix} Reply \`!approve ${id}\` or \`!deny ${id}\`.`;
  }

  /** Check if any command session is active for the given channel arc (serverTag#channelName). */
  private hasActiveCommandSessionForChannel(arc: string): boolean {
    const prefix = `${arc}\0`;
    for (const key of this.activeSteers.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  // ── Session lifecycle: passives ──

  private async handlePassiveMessage(
    message: RoomMessage,
    sendResponse: SendResponse,
  ): Promise<void> {
    // Passive messages with an active command session for this key are already
    // caught by the synchronous fast-path in handleIncomingMessage — they never
    // reach here.  This method only handles passives with no active command session.

    // Try proactive: steer into running proactive agent, or start new session.
    // Check ANY active command session in the same channel (not just same nick)
    // to avoid launching a proactive agent that duplicates an in-flight command.
    const arc = message.arc;
    this.proactiveRunner?.steerOrStart(
      message,
      sendResponse,
      () => this.hasActiveCommandSessionForChannel(arc),
    );

    await this.executor.triggerAutoChronicler(message);
  }
}
