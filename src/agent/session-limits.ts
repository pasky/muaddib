import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { StopReason, Usage } from "@earendil-works/pi-ai";

import { isAssistantMessage } from "./message.js";
import type { Logger } from "../app/logging.js";
import { accumulateUsage, emptyUsage } from "../cost/usage.js";

/** Mutable response-delivery state — bumped externally when a response is delivered. */
export interface ResponseTracker {
  lastResponseAt: number;
  responseCount: number;
}

/**
 * Progress nudges back off exponentially with each response already delivered
 * (base, 2×, 4×, 8× base), so long tasks don't keep narrating at the base rate.
 */
const MAX_PROGRESS_BACKOFF_DOUBLINGS = 3;

const INITIAL_PROGRESS_NUDGE =
  "*If* you are going to call tools for a multi-step or time-consuming task, put an extremely brief one-line <status>...</status> first describing what you are doing, then make the tool call in this same turn so the user gets quick feedback (skip <status> if you are answering now or just doing a single quick lookup; it is machine-readable and dropped when you answer). Never put your actual answer inside <status>.";

const SUBSEQUENT_PROGRESS_NUDGE =
  "*If* you are going to call more tools *and* have something worth telling the user (a key finding, a change of plan, or a heads-up that this will take a while), put an extremely brief one-line <status>...</status> first, then make the tool call in this same turn (machine-readable: a status note is dropped instead of delivered when it turns out you are already answering). Do not narrate routine steps - when in doubt, skip the status. Never put your actual answer inside <status>. Continue now.";

/**
 * Boundary between the preloaded context and this invocation's own turns,
 * held as the identity of the last preloaded message rather than as an index:
 * compaction rewrites the message list, and any index captured beforehand is
 * meaningless afterwards. A message that compaction summarized away is simply
 * no longer found, and everything left counts as invocation content.
 */
export interface InvocationStart {
  boundary: AgentMessage | null;
}

/**
 * Session budget tracking: billed usage accumulated from every LLM call of the
 * session (agent turns, auto-retries, and compaction summarizations — whether
 * or not pi accepted their result), with peak context length (input +
 * cacheRead + cacheWrite of any single call) and cumulative cost checked
 * against configurable ceilings. The cost ceiling also covers what the
 * session's tools spent (image generation, subagents such as oracle), fed in
 * via `recordToolSpend`.
 *
 * Owned by the session factory, which feeds `recordUsage` from the stream
 * function every LLM call passes through; consulted by the nudge policy below.
 * When the budget is exhausted the agent is first nudged (ephemerally) to wrap
 * up, and `recordTurnEnd` arms a safety vent that requests a hard abort if the
 * agent keeps calling tools for 10 more turns past the limit.
 *
 * This is also the source of truth for what the session cost: compaction
 * truncates `session.messages` and its summarization call is never represented
 * there, so summing usage over surviving messages undercounts. Billing reads
 * it through `takeUsage()`, which hands over everything recorded since the
 * previous take — so the main run and each follow-up prompt on the same session
 * get exactly their own share.
 */
export class SessionLimits {
  private readonly initialMaxContextLength: number;
  private readonly initialMaxCostUsd: number;
  private maxContextLength: number;
  private maxCostUsd: number;
  private peakContextLength = 0;
  private cumulativeCost = 0;
  private turnsSinceSoftLimit = 0;
  private untakenUsage = emptyUsage();
  private untakenPeakTurnInput = 0;

  constructor(maxContextLength: number, maxCostUsd: number) {
    this.initialMaxContextLength = maxContextLength;
    this.initialMaxCostUsd = maxCostUsd;
    this.maxContextLength = maxContextLength;
    this.maxCostUsd = maxCostUsd;
  }

  /** Either budget ceiling has been hit. */
  get reached(): boolean {
    return this.peakContextLength >= this.maxContextLength || this.cumulativeCost >= this.maxCostUsd;
  }

  /** Within 80% of either ceiling — used to suppress progress nudges. */
  get nearLimit(): boolean {
    return (
      this.peakContextLength >= this.maxContextLength * 0.8 ||
      this.cumulativeCost >= this.maxCostUsd * 0.8
    );
  }

  /**
   * Hand over everything billed since the previous take (or since the start)
   * and start a fresh tally. The limit ceilings are unaffected.
   */
  takeUsage(): { usage: Usage; peakTurnInput: number } {
    const taken = { usage: this.untakenUsage, peakTurnInput: this.untakenPeakTurnInput };
    this.untakenUsage = emptyUsage();
    this.untakenPeakTurnInput = 0;
    return taken;
  }

  /** Record one LLM call's billed usage. */
  recordUsage(usage: Usage): void {
    const turnContext = usage.input + usage.cacheRead + usage.cacheWrite;
    this.peakContextLength = Math.max(this.peakContextLength, turnContext);
    this.cumulativeCost += usage.cost.total;
    accumulateUsage(this.untakenUsage, usage);
    this.untakenPeakTurnInput = Math.max(this.untakenPeakTurnInput, turnContext);
  }

  /**
   * Count a tool's spend toward the cost ceiling. Unlike `recordUsage`, it is
   * not handed over by `takeUsage`: the tool billed it into the cost span
   * itself.
   */
  recordToolSpend(costUsd: number): void {
    this.cumulativeCost += costUsd;
  }

  /**
   * Record the end of an assistant turn. Returns true when the safety vent has
   * tripped and the caller should abort the prompt loop.
   */
  recordTurnEnd(stopReason: StopReason | undefined): boolean {
    if (this.reached && stopReason === "toolUse") {
      this.turnsSinceSoftLimit += 1;
    }
    return this.reached && this.turnsSinceSoftLimit >= 10;
  }

  /**
   * Raise the ceilings mid-session (e.g. user-approved extension). Increments
   * are floored at 10% of the ORIGINAL configured limits so a tiny bump still
   * meaningfully unblocks the session, and apply on top of what was already
   * used when that overshot the ceiling (a single subagent tool call can).
   * Re-arms the safety vent: the extended budget grants a fresh 10-turn window
   * if the new ceiling is reached again.
   */
  bump(tokens: number, costUsd: number): void {
    this.maxContextLength = Math.max(this.maxContextLength, this.peakContextLength) +
      Math.max(tokens, Math.ceil(this.initialMaxContextLength * 0.1));
    this.maxCostUsd = Math.max(this.maxCostUsd, this.cumulativeCost) +
      Math.max(costUsd, this.initialMaxCostUsd * 0.1);
    this.turnsSinceSoftLimit = 0;
  }
}

/**
 * Build a function that decides what nudge text (if any) to inject for a given
 * assistant turn count. Encapsulates all policy: metaReminder, progress
 * threshold, high-reasoning first-turn special case, and near-limit
 * suppression.
 */
export function createNudgeDecider(
  limits: SessionLimits,
  sessionStartTime: number,
  thinkingLevel: ThinkingLevel,
  responseTracker: ResponseTracker,
  metaReminder?: string,
  progressThresholdSeconds?: number,
): (turnCount: number) => string | null {
  return (turnCount: number): string | null => {
    const parts: string[] = [];

    if (metaReminder) {
      parts.push(metaReminder);
    }

    // Suppress progress nudges when within 80% of either limit.
    if (progressThresholdSeconds != null && !limits.nearLimit) {
      const now = Date.now();
      const lastActivity = Math.max(sessionStartTime, responseTracker.lastResponseAt);
      const elapsedSinceLastReport = (now - lastActivity) / 1000;
      const hasReported = responseTracker.responseCount > 0;
      const threshold = progressThresholdSeconds *
        2 ** Math.min(responseTracker.responseCount, MAX_PROGRESS_BACKOFF_DOUBLINGS);
      const isHighReasoning =
        thinkingLevel === "medium" || thinkingLevel === "high" || thinkingLevel === "xhigh" || thinkingLevel === "max";
      // Before the user has received any update, nudge early on turn 0 (so slow
      // first tools/tasks get an upfront heads-up) and fall back to turn 1 if
      // turn 0 skipped it. Once any update has gone out, rely on the timer.
      const isEarlyHighReasoning = !hasReported && isHighReasoning && (turnCount === 0 || turnCount === 1);

      if (isEarlyHighReasoning || elapsedSinceLastReport >= threshold) {
        parts.push(hasReported ? SUBSEQUENT_PROGRESS_NUDGE : INITIAL_PROGRESS_NUDGE);
      }
    }

    return parts.length > 0 ? parts.join(" ") : null;
  };
}

/**
 * Build a transformContext function that injects internal <meta> nudges
 * (and session-limit messages) ephemerally into the LLM context just before
 * each assistant call.  The injected message is visible to the LLM but never
 * persisted into agent.state.messages, so it cannot trigger extra turns.
 */
export function createInternalNudgeTransform(
  invocationStart: InvocationStart,
  limits: SessionLimits,
  getNudgeText: (turnCount: number) => string | null,
  logger: Logger,
) {
  return async (messages: AgentMessage[]): Promise<AgentMessage[]> => {
    // Count assistant turns produced in this invocation (not from preloaded context).
    const boundary = invocationStart.boundary ? messages.indexOf(invocationStart.boundary) : -1;
    const invocationMessages = boundary >= 0 ? messages.slice(boundary + 1) : messages;
    const turnCount = invocationMessages.filter(isAssistantMessage).length;

    // When session limit is reached, inject the limit message instead of
    // regular nudges.
    if (limits.reached) {
      const lastMsg = invocationMessages.at(-1) as { role?: string } | undefined;
      const lastIsToolResult = lastMsg?.role === "toolResult";
      if (!lastIsToolResult) return messages;

      logger.debug("session_limit_nudge_injected via transformContext");
      return [
        ...messages,
        {
          role: "user",
          content: [{ type: "text", text: "<meta>You have reached your session limit - time to provide your final text response.</meta>" }],
          timestamp: Date.now(),
        } as AgentMessage,
      ];
    }

    const isFirstTurn = turnCount === 0;
    const lastMsg = invocationMessages.at(-1) as { role?: string; stopReason?: string } | undefined;
    const lastIsToolResult = lastMsg?.role === "toolResult";
    // The most recent assistant message (immediately before the toolResult block)
    const lastAssistant = [...invocationMessages].reverse().find(isAssistantMessage);
    const lastStopReason = lastAssistant?.stopReason;
    const isAfterToolUse = lastIsToolResult && lastStopReason === "toolUse";

    if (!isFirstTurn && !isAfterToolUse) {
      return messages;
    }

    const nudgeContent = getNudgeText(turnCount);
    if (nudgeContent === null) {
      return messages;
    }

    const nudgeText = `<meta>${nudgeContent}</meta>`;
    logger.debug(
      `internal_nudge_injected turnCount=${turnCount} isFirstTurn=${isFirstTurn} lastStopReason=${lastStopReason}`,
    );

    return [
      ...messages,
      {
        role: "user",
        content: [{ type: "text", text: nudgeText }],
        timestamp: Date.now(),
      } as AgentMessage,
    ];
  };
}
