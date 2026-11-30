import { type Agent, type AgentMessage, type AgentTool, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

import type { AuthStore } from "../auth/auth-store.js";
import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";

import { extractStatus, extractThinking, isAssistantMessage, isNullSentinel, isTextContent, isToolCall, responseText } from "./message.js";
import { REFUSAL_ERROR_PREFIX, detectRefusalErrorSignal, detectRefusalSignal } from "./refusal-detection.js";
import { stringifyError } from "../utils/index.js";
import { PiAiModelAdapter, type ResolvedPiAiModel } from "../models/pi-ai-model-adapter.js";
import { parseModelSpec } from "../models/model-spec.js";
import {
  createAgentSessionForInvocation,
  type RunnerLogger,
} from "./session-factory.js";
import { compactJson, safeJson, truncateForDebug } from "./debug-utils.js";
import type { SystemPromptParts } from "./system-prompt.js";
import type { ToolSet } from "./tools/types.js";
import type { SessionLimitsConfig } from "../config/muaddib-config.js";
import { currentCostSpan, recordUsage } from "../cost/cost-span.js";
import { LLM_CALL_TYPE, isLlmCallType } from "../cost/llm-call-type.js";
import { capThinkingLevel } from "./thinking-levels.js";

const DEFAULT_EMPTY_COMPLETION_RETRY_PROMPT =
  "<meta>No valid text or tool use found in response. Please try again.</meta>";

const ARTIFACT_TOOLS = new Set(["share_artifact", "generate_image"]);
const ARTIFACT_URL_PATTERN = /(?:Artifact shared|Generated image):\s+(https?:\/\/\S+)/g;

/** Not "off": disabling thinking drops the per-message effort markers that keep the cache. */
type FollowUpThinkingCap = Exclude<ThinkingLevel, "off">;

export interface SessionRunnerOptions {
  model: string;
  /** Mode/persona instructions — must not contain per-run values (cached across sessions). */
  systemPrompt: string;
  /** Per-run instructions (current time, security policy, proactive note, ...), sent last. */
  systemPromptRunContext?: string;
  /**
   * Tools and their session-end cleanup.  SessionRunner extracts the tool list
   * for the agent and automatically calls toolSet.dispose() (if present) at the
   * end of every prompt() call — whether it succeeds or throws.
   */
  toolSet?: ToolSet;
  modelAdapter: PiAiModelAdapter;
  authStorage: AuthStore;
  sessionLimits?: SessionLimitsConfig;
  emptyCompletionRetryPrompt?: string;
  /**
   * Unified response callback — fired for every non-empty assistant text
   * (including the final one), status messages (empty-completion retries),
   * and progress reports.  Fallback suffixes (refusal / vision) are appended
   * automatically once the respective fallback activates.
   */
  /**
   * Delivery callback for assistant text. `interim` marks progress chatter
   * (a turn that still calls tools, a <status> note, a retry notice) rather
   * than the actual answer, so buffering callers can drop it.
   */
  onResponse?: (text: string, meta: { interim: boolean }) => void | Promise<void>;
  llmDebugMaxChars?: number;
  metaReminder?: string;
  progressThresholdSeconds?: number;
  logger?: RunnerLogger;
  onAgentCreated?: (agent: Agent) => void;
  /**
   * When set, persist this prompt() invocation as a pi-coding-agent JSONL
   * session file at this exact path (typically
   * `<gondolin-session-host-dir>/.session-record.jsonl`, or another record
   * file in that directory for nested sessions sharing the same workspace).
   * Omit for an ephemeral in-memory session (used by subsessions without a
   * replayable workspace record, e.g. deepResearch).
   */
  sessionFile?: string;
  /**
   * Only the final turn's response is delivered (quiet/proactive runs), so a
   * final NULL withdraws any earlier unsent draft and must not be overridden
   * by artifact-URL enforcement.
   */
  finalTurnOnly?: boolean;
}

export interface PromptOptions {
  contextMessages?: Message[];
  thinkingLevel?: ThinkingLevel;
  visionFallbackModel?: string;
  /** Models to retry with, in order, when the current model issues a content refusal. */
  refusalFallbackModels?: string[];
  /** Models to switch to, in order, on transient provider errors (overload, rate limit). */
  overloadFallbackModels?: string[];
}

export interface PromptResult {
  text: string;
  stopReason: string;
  usage: Usage;
  /** Peak single-turn input tokens (input + cacheRead + cacheWrite) — represents actual context window fill. */
  peakTurnInput: number;
  iterations?: number;
  toolCallsCount?: number;
  visionFallbackActivated?: boolean;
  visionFallbackModel?: string;
  refusalFallbackActivated?: boolean;
  /** The fallback model that ultimately answered, when the chain was activated. */
  refusalFallbackModel?: string;
  session?: AgentSession;
  /** Path to the persisted session JSONL file, or `null` when in-memory. */
  sessionFile?: string | null;
  /** Short session identifier (from the session header). */
  sessionId?: string;
  /**
   * Run an internal follow-up prompt (memory update, tool summary) on the
   * finished session. Nothing it produces is delivered via onResponse; its
   * usage is recorded under the current cost span (so wrap the call in
   * `withCostSpan(LLM_CALL_TYPE.X)`), and the budget is extended by 10% of the
   * main run so the follow-up is not starved by an exhausted session limit.
   * Resolves to the follow-up's reply text, or null if it produced none.
   * `maxThinkingLevel` lowers the session's thinking level for this and any
   * later follow-up, unless that would invalidate the provider prompt cache.
   */
  followUp?: (prompt: string, options?: { maxThinkingLevel?: FollowUpThinkingCap }) => Promise<string | null>;
}

/**
 * Provider billing-failure signatures. HTTP status is only matched at the
 * start to avoid false positives on numbers in message bodies.
 * - OpenRouter: 402 "requires more credits" / "Insufficient credits"
 * - DeepSeek: 402 "Insufficient Balance"
 * - Anthropic: 400 "Your credit balance is too low"
 * - OpenAI: 429 "insufficient_quota" / "exceeded your current quota"
 */
const OUT_OF_CREDITS_RE =
  /^\s*(?:error\s*:?\s*)?402\b|requires more credits|insufficient credits|insufficient balance|insufficient_quota|exceeded your current quota|credit balance is too low|payment required/iu;

export class SessionRunner {
  private readonly model: string;
  private readonly tools: AgentTool<any>[];
  private readonly modelAdapter: PiAiModelAdapter;
  private readonly logger: RunnerLogger;
  private readonly emptyCompletionRetryPrompt: string;
  private readonly onResponse?: (text: string, meta: { interim: boolean }) => void | Promise<void>;
  private readonly llmDebugMaxChars: number;
  private readonly options: SessionRunnerOptions;

  constructor(options: SessionRunnerOptions) {
    this.options = options;
    this.model = options.model;
    this.tools = options.toolSet?.tools ?? [];
    this.modelAdapter = options.modelAdapter;
    this.logger = options.logger ?? console;
    this.emptyCompletionRetryPrompt =
      options.emptyCompletionRetryPrompt ?? DEFAULT_EMPTY_COMPLETION_RETRY_PROMPT;
    this.onResponse = options.onResponse;
    this.llmDebugMaxChars = Math.max(500, Math.floor(options.llmDebugMaxChars ?? 120_000));
  }

  async prompt(prompt: string, options: PromptOptions = {}): Promise<PromptResult> {
    const toolSet = this.options.toolSet;
    const run = [toolSet?.systemPromptRunContext, this.options.systemPromptRunContext]
      .filter(Boolean)
      .join("\n\n");
    const systemPrompt: SystemPromptParts = {
      mode: this.options.systemPrompt,
      ...(toolSet?.systemPromptSuffix ? { arc: toolSet.systemPromptSuffix } : {}),
      ...(run ? { run } : {}),
    };
    let sessionCtx: Awaited<ReturnType<typeof createAgentSessionForInvocation>>;
    try {
      sessionCtx = await createAgentSessionForInvocation({
        model: this.model,
        systemPrompt,
        tools: this.tools,
        modelAdapter: this.modelAdapter,
        authStorage: this.options.authStorage,
        contextMessages: options.contextMessages,
        thinkingLevel: options.thinkingLevel,
        sessionLimits: this.options.sessionLimits,
        visionFallbackModel: options.visionFallbackModel,
        overloadFallbackModels: options.overloadFallbackModels,
        llmDebugMaxChars: this.llmDebugMaxChars,
        metaReminder: this.options.metaReminder,
        progressThresholdSeconds: this.options.progressThresholdSeconds,
        logger: this.logger,
        sessionFile: this.options.sessionFile,
      });
    } catch (error) {
      // Session creation failed: no session to dispose, but the toolSet
      // (e.g. a Gondolin VM refcount) is ours to release.
      if (toolSet?.dispose) {
        try {
          await toolSet.dispose();
        } catch (cleanupError) {
          this.logger.warn(`toolSet cleanup after failed session creation threw: ${stringifyError(cleanupError)}`);
        }
      }
      throw error;
    }

    const { session, agent } = sessionCtx;

    // Wrap session.dispose immediately after creation (plain assignments, cannot
    // throw) so every later failure path has a single full-cleanup entrypoint.
    // It chains unsubscribe + toolSet.dispose() (e.g. Gondolin checkpoint)
    // before the original dispose; the inner try/finally guarantees the
    // AgentSession is disposed even when toolSet cleanup throws.  On the
    // success path this keeps the VM alive until the caller is done with the
    // session (e.g. for a memory-update prompt after the main response).
    const origDispose = typeof session.dispose === "function"
      ? session.dispose.bind(session)
      : undefined;
    let toolSetDisposed = false;
    let unsubscribed = false;
    let unsubscribe: (() => void) | undefined;
    session.dispose = async () => {
      if (!unsubscribed) {
        unsubscribed = true;
        unsubscribe?.();
      }
      try {
        if (!toolSetDisposed && toolSet?.dispose) {
          toolSetDisposed = true;
          await toolSet.dispose();
        }
      } finally {
        await origDispose?.();
      }
    };

    let sessionReturned = false;
    let usageRecorded = false;
    let promptAttempted = false;
    try {
      this.options.onAgentCreated?.(agent);
      let iterations = 0;
      let toolCallsCount = 0;

      // Mutable suffix appended to every onResponse call.  Updated by
      // promptWithRefusalFallback (refusal) and the tool_execution_end
      // handler (vision) so that all messages after a fallback carry the
      // annotation — not just the final response.
      let responseSuffix = "";
      let lastCreatedArtifactUrl: string | undefined;
      // When true, onResponse is skipped and text is logged at INFO instead.
      // Toggled by the muteResponses() handle returned in PromptResult so
      // callers can silence delivery before background work (memory update).
      let responseMuted = false;

      // Queue async onResponse deliveries and flush them before prompt() returns.
      // This guarantees callers don't observe "prompt completed" before room sends
      // and history persistence have finished.
      let pendingResponseDelivery: Promise<void> = Promise.resolve();
      let pendingResponseError: unknown = null;
      const deliveredAssistantMessages = new WeakSet<object>();
      const queueResponseDelivery = (text: string, interim = false): void => {
        pendingResponseDelivery = pendingResponseDelivery
          .then(async () => {
            // Only user-visible text counts as a report for the progress-nudge
            // debounce/backoff; monologue-only or NULL turns reach nobody.
            const visible = extractThinking(text).text;
            if (visible && !isNullSentinel(visible)) {
              sessionCtx.responseTracker.lastResponseAt = Date.now();
              sessionCtx.responseTracker.responseCount += 1;
            }
            await this.onResponse?.(text, { interim });
          })
          .catch((error) => {
            if (pendingResponseError === null) {
              pendingResponseError = error;
            }
          });
      };

      let pendingArtifactUrlRetry: string | undefined;
      let artifactUrlRetryAttempted = false;
      const queueArtifactUrlRetryIfNeeded = (assistantMessage: unknown, text: string): boolean => {
        if (this.options.finalTurnOnly && isNullSentinel(text)) {
          // Withdrawal: there is no message left to carry the URL.
          pendingArtifactUrlRetry = undefined;
          return false;
        }
        if (!lastCreatedArtifactUrl || artifactUrlRetryAttempted || pendingArtifactUrlRetry ||
            !isPotentialFinalAssistantMessage(assistantMessage) || text.includes(lastCreatedArtifactUrl)) {
          return false;
        }
        pendingArtifactUrlRetry = lastCreatedArtifactUrl;
        return true;
      };

      let annotatedOverloadFallback: string | null = null;
      unsubscribe = session.subscribe((event) => {
        if (event.type === "turn_end") {
          iterations += 1;
          return;
        }

        // The factory's own listener (registered first) has already switched
        // the model by the time this one runs.
        if (event.type === "auto_retry_start") {
          const overloadFallback = sessionCtx.getOverloadFallbackModel();
          if (overloadFallback && overloadFallback !== annotatedOverloadFallback) {
            annotatedOverloadFallback = overloadFallback;
            const spec = parseModelSpec(overloadFallback);
            responseSuffix = `${responseSuffix} [overload fallback to ${spec.modelId}]`.trim();
          }
          return;
        }

        if (event.type === "tool_execution_start") {
          toolCallsCount += 1;
          this.logger.info(`Tool ${event.toolName} started: ${summarizeToolPayload(event.args, this.llmDebugMaxChars)}`);
          return;
        }

        if (event.type === "message_end") {
          const message = event.message as { role?: string };
          if (message.role === "assistant") {
            const { text, interim } = applyStatusPolicy(
              extractAssistantTextFromEvent(event.message).trim(),
              event.message,
              this.logger,
            );
            const assistantMessageObj = event.message && typeof event.message === "object"
              ? event.message as object
              : null;
            // A provider refusal may carry boilerplate body text (e.g. "The request
            // was rejected because it was considered high risk"); never deliver it —
            // promptWithRefusalFallback retries or surfaces it as a refusal error.
            const refusal = errorRefusalSignal(event.message);
            const queuedArtifactRetry = text && !responseMuted && !refusal
              ? queueArtifactUrlRetryIfNeeded(event.message, text)
              : false;
            if (text && refusal) {
              this.logger.warn(`Suppressing refused response (${refusal})`, truncateForDebug(text, 200));
            } else if (text && this.onResponse && !responseMuted) {
              if (!assistantMessageObj || !deliveredAssistantMessages.has(assistantMessageObj)) {
                if (queuedArtifactRetry) {
                  this.logger.debug("Deferring assistant response missing last artifact URL", `url=${pendingArtifactUrlRetry ?? "unknown"}`);
                } else {
                  if (assistantMessageObj) {
                    deliveredAssistantMessages.add(assistantMessageObj);
                  }
                  // Don't decorate NULL sentinel responses with suffixes — they must
                  // pass through to onResponse unchanged so callers can suppress them.
                  const decorated = responseSuffix && !isNullSentinel(text)
                    ? `${text} ${responseSuffix}`
                    : text;
                  queueResponseDelivery(decorated, interim);
                }
              }
            } else if (text && responseMuted) {
              this.logger.info("Suppressing post-response text", truncateForDebug(text, 200));
            }

            this.logger.debug(
              "llm_io response agent_stream",
              safeJson(renderMessageForDebug(event.message, this.llmDebugMaxChars), this.llmDebugMaxChars),
            );
          }
          return;
        }

        if (event.type === "tool_execution_end") {
          if (event.isError) {
            this.logger.warn(`Tool ${event.toolName} failed: ${summarizeToolPayload(event.result, this.llmDebugMaxChars)}`);
          } else {
            this.logger.info(`Tool ${event.toolName} executed: ${summarizeToolPayload(event.result, this.llmDebugMaxChars)}`);
          }
          this.logger.debug(
            "tool_execution_end details",
            safeJson({
              toolName: event.toolName,
              isError: event.isError,
              result: event.result,
            }, this.llmDebugMaxChars),
          );

          if (!event.isError && ARTIFACT_TOOLS.has(event.toolName)) {
            lastCreatedArtifactUrl = extractCreatedArtifactUrl(event.result) ?? lastCreatedArtifactUrl;
          }

          // Vision fallback: once activated, annotate all subsequent responses.
          if (!event.isError && !responseSuffix.includes("vision fallback") &&
              sessionCtx.getVisionFallbackActivated() && options.visionFallbackModel) {
            const spec = parseModelSpec(options.visionFallbackModel);
            responseSuffix = `${responseSuffix} [vision fallback to ${spec.modelId}]`.trim();
          }
        }
      });

      // Provider-key preflight: inside the try so a missing key still runs the
      // finally cleanup instead of leaking the freshly created session.
      const primaryProvider = (await this.modelAdapter.resolve(this.model)).spec.provider;
      await sessionCtx.ensureProviderKey(primaryProvider);
      promptAttempted = true;

      const refusalFallbackModel = await this.promptWithRefusalFallback(
        session,
        prompt,
        options.refusalFallbackModels ?? [],
        sessionCtx.ensureProviderKey,
        sessionCtx.switchModel,
        (suffix) => { responseSuffix = `${responseSuffix} ${suffix}`.trim(); },
      );

      // Drain steers that raced with pi-agent-core's single post-turn_end poll.
      while (agent.hasQueuedMessages()) {
        await agent.continue();
      }

      const EMPTY_RETRY_DELAYS_MS = [5_000, 20_000, 60_000];
      // Treat "[internal monologue]" as empty — these are suppressed by
      // cleanResponseText in command-executor.ts, so the user would see nothing.
      let text = stripUndeliverableResponse(extractLastAssistantText(session.messages));
      // Iterates one past the delays so the terminal response is classified too.
      for (let i = 0; i <= EMPTY_RETRY_DELAYS_MS.length && !text; i += 1) {
        const emptyMsg = findLastAssistantMessage(session.messages);
        const reason = emptyMsg?.stopReason ?? "unknown";
        const errorDetail = emptyMsg?.errorMessage ? `: ${emptyMsg.errorMessage}` : "";
        // Hard billing failures won't resolve on retry — fail fast with an
        // actionable message instead of burning through the delays.
        if (emptyMsg?.errorMessage && OUT_OF_CREDITS_RE.test(emptyMsg.errorMessage)) {
          this.logger.error(`Out of credits for ${emptyMsg.model}: stopReason=${reason}${errorDetail}`);
          throw new Error(
            `${emptyMsg.model} is currently out of credits, consider switching mode (send me !h for more info about modes)`,
          );
        }
        // A first-attempt refusal was already handled by promptWithRefusalFallback;
        // this catches a refusal that only appears on an empty-completion retry.
        // Refusals are deterministic — surface it instead of burning the delays.
        const refusalSignal = errorRefusalSignal(emptyMsg);
        if (refusalSignal && emptyMsg?.errorMessage) {
          this.logger.error(`Model refused (${refusalSignal}): ${emptyMsg.errorMessage}`);
          throw new Error(`${REFUSAL_ERROR_PREFIX}${emptyMsg.errorMessage}`);
        }
        if (i === EMPTY_RETRY_DELAYS_MS.length) {
          throw new Error(`Agent produced empty completion after ${EMPTY_RETRY_DELAYS_MS.length} retries.`);
        }
        const delaySec = EMPTY_RETRY_DELAYS_MS[i] / 1_000;
        const retryMsg = `Error: empty assistant text (stopReason=${reason}${errorDetail}), retrying in ${delaySec}s (${i + 1}/${EMPTY_RETRY_DELAYS_MS.length})`;
        this.logger.error(retryMsg);
        if (this.onResponse) {
          queueResponseDelivery(retryMsg, true);
          await pendingResponseDelivery;
          if (pendingResponseError !== null) {
            throw pendingResponseError;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, EMPTY_RETRY_DELAYS_MS[i]));
        await session.prompt(this.emptyCompletionRetryPrompt);
        this.logLlmIo(`after_empty_retry_${i + 1}`, session.messages);
        text = stripUndeliverableResponse(extractLastAssistantText(session.messages));
      }

      // The message_end hook queues this when it suppresses a response that
      // created an artifact but omitted the URL.  The fallback call covers rare
      // mocked/provider paths that append a final assistant message without a
      // message_end event.
      queueArtifactUrlRetryIfNeeded(findLastAssistantMessage(session.messages), text);
      if (pendingArtifactUrlRetry) {
        const url = pendingArtifactUrlRetry;
        pendingArtifactUrlRetry = undefined;
        artifactUrlRetryAttempted = true;
        this.logger.warn("Response missing last artifact URL, retrying", `url=${url}`);
        await session.prompt(buildArtifactUrlRetryPrompt(url));
        const retryText = stripUndeliverableResponse(extractLastAssistantText(session.messages));
        if (retryText) {
          text = retryText;
        }
      }

      const lastAssistant = findLastAssistantMessage(session.messages);
      // Recompute the status verdict for the missing-message_end fallback path,
      // so a status-only final message stays flagged interim here too.
      const finalInterim = lastAssistant
        ? applyStatusPolicy(responseText(lastAssistant), lastAssistant).interim
        : false;
      const finalResponseText = responseSuffix ? `${text} ${responseSuffix}` : text;
      const finalAlreadyDelivered =
        lastAssistant !== null && deliveredAssistantMessages.has(lastAssistant);

      if (this.onResponse && !responseMuted && !finalAlreadyDelivered) {
        if (lastAssistant) {
          deliveredAssistantMessages.add(lastAssistant);
        }
        queueResponseDelivery(finalResponseText, finalInterim);
      }

      await pendingResponseDelivery;
      if (pendingResponseError !== null) {
        throw pendingResponseError;
      }

      const usageSummary = sessionCtx.takeUsage();
      const callType = resolveCurrentLlmCallType();
      recordUsage(callType, this.model, usageSummary.usage);
      usageRecorded = true;

      sessionReturned = true;
      return {
        text,
        stopReason: lastAssistant?.stopReason ?? "stop",
        ...usageSummary,
        iterations,
        toolCallsCount,
        visionFallbackActivated: sessionCtx.getVisionFallbackActivated(),
        visionFallbackModel: sessionCtx.getVisionFallbackActivated()
          ? options.visionFallbackModel
          : undefined,
        refusalFallbackActivated: refusalFallbackModel !== null,
        refusalFallbackModel: refusalFallbackModel ?? undefined,
        session,
        sessionFile: sessionCtx.sessionFile,
        sessionId: sessionCtx.sessionId,
        followUp: async (followUpPrompt: string, followUpOptions?: { maxThinkingLevel?: FollowUpThinkingCap }) => {
          responseMuted = true;
          if (followUpOptions?.maxThinkingLevel && thinkingChangeKeepsCache(session.messages)) {
            const capped = capThinkingLevel(session.thinkingLevel, followUpOptions.maxThinkingLevel);
            if (capped !== session.thinkingLevel) {
              session.setThinkingLevel(capped);
            }
          }
          const mainUsage = usageSummary.usage;
          sessionCtx.bumpSessionLimits(
            Math.ceil((mainUsage.input + mainUsage.cacheRead + mainUsage.cacheWrite) * 0.1),
            mainUsage.cost.total * 0.1,
          );
          // Identify the reply by message identity, not by list offset: pi may
          // auto-compact at the start of this prompt (a long main run is exactly
          // what pushes context past the threshold), rewriting session.messages.
          const before = findLastAssistantMessage(session.messages);
          try {
            await session.prompt(followUpPrompt);
          } finally {
            recordUsage(resolveCurrentLlmCallType(), this.model, sessionCtx.takeUsage().usage);
          }
          const reply = findLastAssistantMessage(session.messages);
          return reply && reply !== before ? responseText(reply).trim() || null : null;
        },
      };
    } finally {
      // Only account usage when the preflight passed — a failed key check made
      // no LLM calls.
      if (!usageRecorded && promptAttempted) {
        recordUsage(resolveCurrentLlmCallType(), this.model, sessionCtx.takeUsage().usage);
      }
      // Error-path safety: if the session is never returned (exception before
      // return), run the full wrapped dispose (unsubscribe + toolSet.dispose +
      // AgentSession.dispose).  On the success path it is deferred — the
      // caller triggers it via session.dispose().  Cleanup failures are logged
      // rather than thrown so they cannot mask the primary error.
      if (!sessionReturned) {
        try {
          await session.dispose();
        } catch (cleanupError) {
          this.logger.warn(`Session cleanup after failed prompt() threw: ${stringifyError(cleanupError)}`);
        }
      }
    }
  }

  private logLlmIo(stage: string, messages: readonly AgentMessage[]): void {
    const rendered = messages.map((message) => renderMessageForDebug(message, this.llmDebugMaxChars));
    this.logger.debug(`llm_io ${stage}`, safeJson(rendered, this.llmDebugMaxChars));
  }

  /**
   * Prompt the session, walking the fallback chain while refusals are detected.
   * Returns the last activated fallback model spec, or null if only the primary
   * model was prompted.  When the last model in the chain refuses too, a
   * body-text refusal is returned as ordinary text; an error-shaped or thrown
   * provider refusal is raised as a REFUSAL_ERROR_PREFIX error.
   */
  private async promptWithRefusalFallback(
    session: AgentSession,
    prompt: string,
    refusalFallbackModels: readonly string[],
    ensureProviderKey: (provider: string) => Promise<void>,
    switchModel: (resolved: ResolvedPiAiModel) => void,
    addSuffix: (suffix: string) => void,
  ): Promise<string | null> {
    let activeFallback: string | null = null;
    for (let i = 0; ; i += 1) {
      const nextFallback = refusalFallbackModels[i] ?? null;
      // Provider refusal text when the model refused via an error (thrown or
      // stopReason "error"); null when it answered or refused in body text.
      let errorRefusalMessage: string | null = null;
      let errorRefusalCause: unknown;
      try {
        await session.prompt(prompt);

        // Anthropic refusals arrive as an empty message with stopReason "error"
        // and the refusal in errorMessage, not the body — probe both.
        const lastMessage = findLastAssistantMessage(session.messages);
        const bodyRefusal = detectRefusalSignal(extractLastAssistantText(session.messages));
        if (errorRefusalSignal(lastMessage)) {
          errorRefusalMessage = lastMessage?.errorMessage ?? "";
        } else if (!bodyRefusal || nextFallback === null) {
          // Answered, or a body-text refusal with nobody left to ask: deliver as-is.
          return activeFallback;
        }
      } catch (error) {
        errorRefusalMessage = stringifyError(error);
        if (!detectRefusalErrorSignal(errorRefusalMessage)) {
          throw error;
        }
        errorRefusalCause = error;
      }
      if (nextFallback === null) {
        // Deterministic — the empty-completion retry loop must not re-prompt.
        this.logger.error(`Model refused: ${errorRefusalMessage}`);
        throw new Error(`${REFUSAL_ERROR_PREFIX}${errorRefusalMessage}`, { cause: errorRefusalCause });
      }

      const fallbackModel = await this.modelAdapter.resolve(nextFallback);
      await ensureProviderKey(fallbackModel.spec.provider);
      switchModel(fallbackModel);
      addSuffix(`[refusal fallback to ${fallbackModel.spec.modelId}]`);
      activeFallback = nextFallback;
    }
  }
}

/**
 * Return the text of the last non-aborted assistant message.
 * This is intentionally the *last* message — callers must see what the LLM
 * actually produced last, not an earlier message with "better" content.
 * Aborted turns (empty content from session.abort()) are the only exception.
 */
function extractLastAssistantText(messages: readonly AgentMessage[]): string {
  const assistant = findLastAssistantMessage(messages);
  return assistant ? applyStatusPolicy(responseText(assistant), assistant).text : "";
}

/**
 * Responses that would be suppressed by cleanResponseText (command-executor.ts)
 * are treated as empty here so the retry loop re-prompts instead of returning
 * a response the user never sees.
 */
function stripUndeliverableResponse(text: string): string {
  if (text.startsWith("[internal monologue]")) return "";
  // A completion that is entirely an inline <thinking> block is stripped
  // before room delivery (command-executor's onResponse), so treat it as
  // empty here to trigger the retry loop instead of ending in silence.
  return extractThinking(text).text;
}

/** Refusal label when the message is a stopReason "error" provider refusal. */
function errorRefusalSignal(message: AgentMessage | null): string | null {
  return message && isAssistantMessage(message) && message.stopReason === "error" && message.errorMessage
    ? detectRefusalErrorSignal(message.errorMessage)
    : null;
}

/**
 * Whether changing the thinking level mid-session keeps the provider prompt
 * cache: only when pi-ai sends the level as a per-message effort marker, which
 * it records on the reply as `providerThinkingLevel` (depends on model and
 * auth, e.g. not with ChatGPT sign-in). A changed top-level setting misses the
 * cache - on Anthropic per its docs, on Gemini via OpenRouter as measured.
 */
function thinkingChangeKeepsCache(messages: readonly AgentMessage[]): boolean {
  return findLastAssistantMessage(messages)?.providerThinkingLevel !== undefined;
}

function findLastAssistantMessage(messages: readonly AgentMessage[]): AssistantMessage | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (isAssistantMessage(msg) && msg.stopReason !== "aborted") {
      return msg;
    }
  }
  return null;
}

function buildArtifactUrlRetryPrompt(url: string): string {
  return `<meta>Your response must include the artifact URL you created so the user can access it. Missing URL: ${url}. Please respond again and include the URL in your answer.</meta>`;
}

function extractCreatedArtifactUrl(result: unknown): string | undefined {
  const text = textPayload(result);
  return [...text.matchAll(ARTIFACT_URL_PATTERN)].map((match) => match[1]).at(-1);
}

function textPayload(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.filter(isTextContent).map((block) => block.text).join("\n");
  if (value && typeof value === "object" && "content" in value) {
    return textPayload((value as { content: unknown }).content);
  }
  return "";
}

/**
 * Resolve `<status>` progress notes (requested by the progress nudge) against
 * the turn they arrived in: keep them while the model is still working (this
 * turn calls tools), drop them once it is answering, since a status line glued
 * in front of the answer reaches the room as a redundant restatement and eats
 * into the room's response length budget. A final message that is *only* a
 * status still gets delivered - silence would be worse.
 */
function applyStatusPolicy(
  text: string,
  message: unknown,
  logger?: RunnerLogger,
): { text: string; interim: boolean } {
  const stillWorking = !isPotentialFinalAssistantMessage(message);
  const { text: body, status, matched } = extractStatus(text);
  if (!matched) return { text, interim: stillWorking };
  if (stillWorking) {
    return { text: body ? `${status}\n\n${body}` : status, interim: true };
  }
  // "Status-only" is judged on *visible* body: extractStatus preserves leading
  // <thinking> blocks (they still have to reach monologue persistence), and
  // mistaking those for an answer would drop the status and leave a completion
  // that stripUndeliverableResponse() sees as empty - i.e. pointless retries.
  if (!extractThinking(body).text) {
    // Nothing but a status note: deliver it (silence would be worse) but flag
    // it as interim so quiet/proactive callers don't publish it as an answer.
    if (!status) return { text: body, interim: true };
    return { text: body ? `${body}\n${status}` : status, interim: true };
  }
  if (status) {
    logger?.debug("Dropping status note from final answer", truncateForDebug(status, 200));
  }
  return { text: body, interim: false };
}

function isPotentialFinalAssistantMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") return true;
  const msg = message as AgentMessage;
  if (!isAssistantMessage(msg)) return false;
  const stopReason = String(msg.stopReason ?? "");
  if (stopReason === "tool_use" || stopReason === "toolUse") return false;
  return !msg.content.some((block) => isToolCall(block));
}

function resolveCurrentLlmCallType() {
  const spanName = currentCostSpan()?.name;
  return spanName && isLlmCallType(spanName)
    ? spanName
    : LLM_CALL_TYPE.AGENT_RUN;
}

function renderMessageForDebug(message: unknown, maxChars: number): Record<string, unknown> {
  if (!message || typeof message !== "object") {
    return { value: truncateForDebug(String(message), maxChars) };
  }

  const record = message as Record<string, unknown>;
  const rendered: Record<string, unknown> = {
    ...record,
    role: typeof record.role === "string" ? record.role : "unknown",
  };

  if ("content" in record) {
    rendered.content = renderContentForDebug(record.content, maxChars);
  }

  return rendered;
}

function renderContentForDebug(content: unknown, maxChars: number): unknown {
  if (typeof content === "string") {
    return truncateForDebug(content, maxChars);
  }

  if (!Array.isArray(content)) {
    return content;
  }

  return content.map((entry) => {
    if (!entry || typeof entry !== "object") {
      return entry;
    }

    const block = entry as { type: string } & Record<string, unknown>;

    if (isTextContent(block)) {
      return {
        ...block,
        text: truncateForDebug(block.text, maxChars),
      };
    }

    if (block.type === "thinking") {
      return {
        ...block,
        thinking: truncateForDebug(String(block.thinking ?? ""), maxChars),
      };
    }

    if (block.type === "image") {
      const data = typeof block.data === "string" ? block.data : "";
      const { data: _data, ...rest } = block;
      return {
        ...rest,
        dataLength: data.length,
        dataPreview: truncateForDebug(data, Math.min(120, maxChars)),
      };
    }

    if (block.type === "image_url" && block.image_url && typeof block.image_url === "object") {
      const inner = block.image_url as Record<string, unknown>;
      if (typeof inner.url === "string" && inner.url.startsWith("data:")) {
        return {
          type: "image_url",
          image_url: { url: truncateForDebug(inner.url, Math.min(120, maxChars)) },
        };
      }
    }

    if (isToolCall(block)) {
      return {
        ...block,
      };
    }

    return block;
  });
}

/** Extract text from a single assistant message event payload. */
function extractAssistantTextFromEvent(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const msg = message as AgentMessage;
  if (!isAssistantMessage(msg)) return "";
  return responseText(msg);
}

function summarizeToolPayload(value: unknown, maxChars: number): string {
  if (typeof value === "string") {
    return truncateForDebug(value.replaceAll("\n", " "), maxChars);
  }

  // For objects with a "content" key, summarize only that key
  if (value && typeof value === "object" && !Array.isArray(value) && "content" in value) {
    return summarizeToolPayload((value as Record<string, unknown>).content, maxChars);
  }

  return compactJson(value, maxChars);
}
