import { readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";

import type { ChatHistoryStore } from "../../history/chat-history-store.js";
import type { RoomConfig, ArtifactsConfig } from "../../config/muaddib-config.js";
import { CONSOLE_LOGGER, RuntimeLogWriter, type Logger } from "../../app/logging.js";
import { appendAttachmentBlock, normalizeName, nowMonotonicSeconds, requireNonEmptyString, sleep, stripLeadingMention } from "../../utils/index.js";
import type { MuaddibRuntime } from "../../runtime.js";
import { RoomMessageHandler } from "../command/message-handler.js";
import { InFlightTaskSet } from "../in-flight-task-set.js";
import { type RoomMessage, buildArc, matchPlatformAllowlist } from "../message.js";
import type { RoomGateway } from "../room-gateway.js";
import {
  sendWithRetryResult,
  type SendRetryEvent,
  createSendRetryEventLogger,
} from "../send-retry.js";
import { SlackSocketTransport } from "./transport.js";
import type { ArcEventsWatcher } from "../../events/watcher.js";

interface CommandLike {
  handleIncomingMessage: RoomMessageHandler["handleIncomingMessage"];
  cancelProactive?(): void;
}

export interface SlackFileAttachment {
  mimetype?: string;
  filetype?: string;
  name?: string;
  title?: string;
  size?: number;
  urlPrivate?: string;
  urlPrivateDownload?: string;
}

/** A forwarded / shared message attachment from Slack (not a file upload). */
export interface SlackSharedMessageAttachment {
  authorName?: string;
  text?: string;
  fallback?: string;
  fromUrl?: string;
}

export interface SlackMessageEvent {
  kind?: "message";
  workspaceId: string;
  workspaceName?: string;
  channelId: string;
  channelName?: string;
  channelType?: string;
  userId?: string;
  username: string;
  text: string;
  mynick: string;
  files?: SlackFileAttachment[];
  /** Forwarded / shared message attachments (not file uploads). */
  sharedMessages?: SlackSharedMessageAttachment[];
  secrets?: Record<string, unknown>;
  botUserId?: string;
  messageTs?: string;
  threadTs?: string;
  isDirectMessage?: boolean;
  mentionsBot?: boolean;
  isFromSelf?: boolean;
}

export interface SlackMessageEditEvent {
  kind: "message_edit";
  workspaceId: string;
  workspaceName?: string;
  channelId: string;
  channelName?: string;
  channelType?: string;
  userId?: string;
  username: string;
  editedMessageTs: string;
  newText: string;
  isFromSelf?: boolean;
}

export type SlackIncomingEvent = SlackMessageEvent | SlackMessageEditEvent;

export interface SlackEventSource {
  connect?(): Promise<void>;
  disconnect?(): Promise<void>;
  receiveEvent(): Promise<SlackIncomingEvent | null>;
}

export interface SlackSendOptions {
  threadTs?: string;
}

export interface SlackSendResult {
  messageTs?: string;
  text?: string;
}

export interface SlackUploadFileOptions {
  filename: string;
  title?: string;
  threadTs?: string;
  snippetType?: string;
}

export interface SlackSender {
  connect?(): Promise<void>;
  disconnect?(): Promise<void>;
  resolveChannelId?(channelName: string): Promise<string>;
  sendMessage(
    channelId: string,
    message: string,
    options?: SlackSendOptions,
  ): Promise<SlackSendResult | void>;
  updateMessage?(
    channelId: string,
    messageTs: string,
    message: string,
  ): Promise<SlackSendResult | void>;
  uploadFile?(
    channelId: string,
    content: Buffer | string,
    options: SlackUploadFileOptions,
  ): Promise<void>;
  formatOutgoingMentions?(message: string): Promise<string>;
  setTypingIndicator?(channelId: string, threadTs: string): Promise<boolean>;
  clearTypingIndicator?(channelId: string, threadTs: string): Promise<void>;
}

export interface SlackRoomMonitorOptions {
  roomConfig: RoomConfig;
  ignoreUsers?: string[];
  history: ChatHistoryStore;
  commandHandler: CommandLike;
  eventSource?: SlackEventSource;
  sender?: SlackSender;
  onSendRetryEvent?: (event: SendRetryEvent) => void;
  logger?: Logger;
  logWriter?: RuntimeLogWriter;
  /** Artifacts config for replacing artifact URLs with Slack file uploads. */
  artifactsConfig?: ArtifactsConfig;
}

export class SlackRoomMonitor {
  private readonly logger: Logger;
  private readonly logWriter?: RuntimeLogWriter;

  static async fromRuntime(
    runtime: MuaddibRuntime,
    options?: { gateway?: RoomGateway; eventsWatcher?: ArcEventsWatcher },
  ): Promise<SlackRoomMonitor[]> {
    const roomConfig = runtime.config.getRoomConfig("slack");
    const enabled = roomConfig.enabled ?? false;
    if (!enabled) {
      return [];
    }

    const appToken = requireNonEmptyString(
      await runtime.authStorage.getApiKey("slack-app"),
      "Slack room is enabled but 'slack-app' API key is missing from auth.json.",
    );

    const workspaceEntries = Object.entries(roomConfig.workspaces ?? {});
    if (workspaceEntries.length === 0) {
      throw new Error("Slack room is enabled but rooms.slack.workspaces is missing.");
    }

    const commandHandler = new RoomMessageHandler(runtime, "slack", {
      eventsWatcher: options?.eventsWatcher,
    });

    const agentConfig = runtime.config.getAgentConfig();
    const artifactsConfig = agentConfig.tools?.artifacts;

    const monitors = await Promise.all(workspaceEntries.map(async ([workspaceId, workspaceConfig]) => {
      const botToken = requireNonEmptyString(
        await runtime.authStorage.getApiKey(`slack-${workspaceId}`),
        `Slack room is enabled but 'slack-${workspaceId}' API key is missing from auth.json.`,
      );

      const transport = new SlackSocketTransport({
        appToken,
        botToken,
        workspaceId,
        workspaceName: workspaceConfig.name,
        botNameFallback: workspaceConfig.name,
        logger: runtime.logger.getLogger(`muaddib.rooms.slack.transport.${workspaceId}`),
      });

      return { monitor: new SlackRoomMonitor({
        roomConfig,
        ignoreUsers: roomConfig.command?.ignoreUsers?.map(String),
        history: runtime.history,
        commandHandler,
        eventSource: transport,
        sender: transport,
        onSendRetryEvent: createSendRetryEventLogger(
          runtime.logger.getLogger(`muaddib.send-retry.slack.${workspaceId}`),
        ),
        logger: runtime.logger.getLogger(`muaddib.rooms.slack.monitor.${workspaceId}`),
        logWriter: runtime.logger,
        artifactsConfig,
      }), transport, channelName: workspaceConfig.name ?? workspaceId };
    }));

    // Register Slack transport on the gateway so events can inject messages.
    // Use the first transport for sending (all workspaces share the same commandHandler).
    if (options?.gateway && monitors.length > 0) {
      const firstTransport = monitors[0]!.transport;
      const logWriter = runtime.logger;
      options.gateway.register("slack", {
        inject: async (serverTag, channelName, content, options) => {
          const rawName = channelName.replace(/^#/, "");
          const channelId = await firstTransport.resolveChannelId(rawName);
          const arc = buildArc(serverTag, channelName);
          const threadId = options?.threadId;
          const message: RoomMessage = {
            serverTag,
            channelName,
            arc,
            nick: "event",
            mynick: "Muaddib",
            content,
            isDirect: true,
            threadId,
            responseThreadId: threadId,
          };
          const eventLogger = runtime.logger.getLogger("muaddib.rooms.slack.gateway");
          const run = async (): Promise<void> => {
            await commandHandler.executeEvent(message, async (text) => {
              const outText = await postProcessOutgoingSlackMessage(text, channelId, threadId, firstTransport, artifactsConfig, eventLogger);
              await firstTransport.sendMessage(channelId, outText, {
                threadTs: threadId,
              });
            });
          };
          await logWriter.withMessageContext({ arc, nick: "event", message: content }, run);
        },
        send: async (_serverTag, channelName, text) => {
          const rawName = channelName.replace(/^#/, "");
          const channelId = await firstTransport.resolveChannelId(rawName);
          await firstTransport.sendMessage(channelId, text);
        },
      });
    }

    return monitors.map((m) => m.monitor);
  }

  constructor(private readonly options: SlackRoomMonitorOptions) {
    this.logger = options.logger ?? CONSOLE_LOGGER;
    this.logWriter = options.logWriter;
  }

  async run(): Promise<void> {
    if (!this.options.eventSource) {
      this.logger.warn("Slack monitor has no event source; skipping run.");
      return;
    }

    const senderIsEventSource = Object.is(this.options.sender, this.options.eventSource);
    const reconnect = this.options.roomConfig.reconnect;

    this.logger.info("Slack monitor starting.");

    let reconnectAttempts = 0;

    try {
      while (true) {
        let eventSourceConnected = false;
        let senderConnected = false;
        const inFlightEvents = new InFlightTaskSet();

        try {
          if (this.options.eventSource.connect) {
            await this.options.eventSource.connect();
            eventSourceConnected = true;
          }

          if (this.options.sender && !senderIsEventSource && this.options.sender.connect) {
            await this.options.sender.connect();
            senderConnected = true;
          }

          while (true) {
            const event = await this.options.eventSource.receiveEvent();
            if (!event) {
              this.logger.info(
                "Slack monitor received null event (graceful shutdown signal); stopping without reconnect.",
              );
              return;
            }

            inFlightEvents.add(
              (isSlackMessageEditEvent(event)
                ? this.processMessageEditEvent(event)
                : this.processMessageEvent(event)
              ).catch((error) => {
                this.logger.error("Slack monitor failed to process event; continuing", error);
              }),
            );
          }
        } catch (error) {
          if (!(reconnect?.enabled ?? false)) {
            throw error;
          }

          reconnectAttempts += 1;
          if (reconnectAttempts > (reconnect?.maxAttempts ?? 5)) {
            throw error;
          }

          this.logger.warn(
            "Slack monitor receive loop failed; reconnecting",
            `attempt=${reconnectAttempts}`,
            `delay_ms=${(reconnect?.delayMs ?? 1_000)}`,
            error,
          );
        } finally {
          await inFlightEvents.waitForAll();

          if (this.options.sender && !senderIsEventSource && senderConnected && this.options.sender.disconnect) {
            await this.options.sender.disconnect();
          }

          if (eventSourceConnected && this.options.eventSource.disconnect) {
            await this.options.eventSource.disconnect();
          }
        }

        await sleep((reconnect?.delayMs ?? 1_000));
      }
    } finally {
      this.options.commandHandler.cancelProactive?.();
      this.logger.info("Slack monitor stopped.");
    }
  }

  async processMessageEvent(event: SlackMessageEvent): Promise<void> {
    if (!event.workspaceId || !event.channelId || !event.username || !event.mynick) {
      return;
    }

    const files = event.files ?? [];
    const sharedMessages = event.sharedMessages ?? [];
    if (!event.text && files.length === 0 && sharedMessages.length === 0) {
      return;
    }

    if (event.isFromSelf) {
      return;
    }

    const ignoreUsers = this.options.ignoreUsers ?? [];
    if (ignoreUsers.some((u) => u.toLowerCase() === event.username.toLowerCase())) {
      return;
    }

    const isDirect = Boolean(event.isDirectMessage || event.mentionsBot);
    const textContent = isDirect
      ? normalizeDirectContent(event.text, event.mynick, event.botUserId)
      : event.text.trim();
    const attachmentBlock = buildSlackAttachmentBlock(files);
    const sharedMessageBlock = buildSlackSharedMessageBlock(sharedMessages);
    const cleanedContent = appendAttachmentBlock(
      appendAttachmentBlock(textContent, attachmentBlock),
      sharedMessageBlock,
    );

    if (!cleanedContent) {
      return;
    }

    const userIdentifier = event.userId ? `${normalizeName(event.username)}_${event.userId}` : undefined;
    const userAllowlist = this.options.roomConfig.userAllowlist;
    const trusted = userAllowlist && userAllowlist.length > 0
      ? matchPlatformAllowlist(userIdentifier, userAllowlist)
      : undefined;
    if (trusted === false && isDirect) {
      // Log the copy-paste-ready identifier so an operator can add it to userAllowlist.
      this.logger.info(
        "Untrusted direct Slack message; add to userAllowlist to grant access",
        `userIdentifier=${userIdentifier ?? "<unknown>"}`,
        `nick=${event.username}`,
      );
    }

    const serverTag = `slack:${event.workspaceName ?? event.workspaceId}`;
    const channelName = resolveSlackChannelName(event);

    const responseThreadId = resolveReplyThreadTs(this.options.roomConfig, event);
    const threadId = event.threadTs ?? responseThreadId;

    const message: RoomMessage = {
      serverTag,
      channelName,
      arc: buildArc(serverTag, channelName),
      nick: event.username,
      userId: event.userId,
      mynick: event.mynick,
      content: cleanedContent,
      isDirect,
      isPrivate: isDirectMessageChannel(event.channelType, event.isDirectMessage),
      trusted,
      // Preserve the mention context for history and LLM (e.g. "@MuaddibLLM keeppandoraopen.org").
      // Only set for channel mentions (not DMs where there is no mention to preserve).
      originalContent: event.mentionsBot && !event.isDirectMessage
        ? `@${event.mynick} ${cleanedContent}`
        : undefined,
      platformId: event.messageTs,
      threadId,
      responseThreadId,
      secrets: event.secrets,
    };

    const sender = this.options.sender;
    const replyEditDebounceSeconds = this.options.roomConfig.replyEditDebounceSeconds ?? 15;
    let lastReplyTs: string | undefined;
    let lastReplyText: string | undefined;
    let lastReplyAtSeconds: number | undefined;
    let typingIndicatorThreadTs: string | undefined;

    const artifactsConfig = this.options.artifactsConfig;

    const breakEditChain = () => {
      lastReplyAtSeconds = undefined;
    };

    const stopTyping = async (): Promise<void> => {
      const threadTs = typingIndicatorThreadTs;
      // Disable refreshes before clearing, including those from late error replies.
      typingIndicatorThreadTs = undefined;
      if (threadTs) {
        await sender?.clearTypingIndicator?.(event.channelId, threadTs);
      }
    };

    const handleIncoming = async (): Promise<void> => {
      await this.options.commandHandler.handleIncomingMessage(message, {
        onSteered: breakEditChain,
        onResponseComplete: stopTyping,
        sendResponse: sender
          ? async (text, sendOptions) => {
              const formattedText = await postProcessOutgoingSlackMessage(text, event.channelId, responseThreadId, sender, artifactsConfig, this.logger);

              const nowSeconds = nowMonotonicSeconds();

              if (
                !sendOptions?.forceNewMessage &&
                sender.updateMessage &&
                lastReplyTs &&
                lastReplyAtSeconds !== undefined &&
                nowSeconds - lastReplyAtSeconds < replyEditDebounceSeconds
              ) {
                const combined = lastReplyText ? `${lastReplyText}\n${formattedText}` : formattedText;
                const targetMessageTs = lastReplyTs;

                const updateResult = await sendWithRetryResult<SlackSendResult>(
                  event.channelId,
                  "slack",
                  this.options.onSendRetryEvent,
                  async () => await sender.updateMessage!(event.channelId, targetMessageTs, combined),
                );

                if (updateResult?.messageTs) {
                  lastReplyTs = updateResult.messageTs;
                }
                lastReplyText = combined;
                lastReplyAtSeconds = nowSeconds;

                if (typingIndicatorThreadTs && sender.setTypingIndicator) {
                  await sender.setTypingIndicator(event.channelId, typingIndicatorThreadTs);
                }

                return { platformId: lastReplyTs, isEdit: true, combinedContent: combined };
              } else {
                const sendResult = await sendWithRetryResult<SlackSendResult>(
                  event.channelId,
                  "slack",
                  this.options.onSendRetryEvent,
                  async () =>
                    await sender.sendMessage(event.channelId, formattedText, {
                      threadTs: responseThreadId,
                    }),
                );

                if (sendResult?.messageTs) {
                  lastReplyTs = sendResult.messageTs;
                }
                lastReplyText = formattedText;
                lastReplyAtSeconds = nowSeconds;
              }

              if (typingIndicatorThreadTs && sender.setTypingIndicator) {
                await sender.setTypingIndicator(event.channelId, typingIndicatorThreadTs);
              }

              return { platformId: lastReplyTs };
            }
          : undefined,
      });
    };

    if (!isDirect) {
      await handleIncoming();
      return;
    }

    const arc = message.arc;
    const typingThreadTs = message.threadId ?? event.messageTs;
    if (sender?.setTypingIndicator && typingThreadTs) {
      if (await sender.setTypingIndicator(event.channelId, typingThreadTs)) {
        typingIndicatorThreadTs = typingThreadTs;
      }
    }

    const runDirectMessage = async (): Promise<void> => {
      this.logger.debug("Processing direct Slack message", `arc=${arc}`, `nick=${message.nick}`);
      try {
        await handleIncoming();
      } finally {
        // Also covers builtins, early returns, and errors before generation completes.
        await stopTyping();
      }
    };

    if (this.logWriter) {
      await this.logWriter.withMessageContext({ arc, nick: message.nick, message: message.content }, runDirectMessage);
    } else {
      await runDirectMessage();
    }
  }

  async processMessageEditEvent(event: SlackMessageEditEvent): Promise<void> {
    if (!event.workspaceId || !event.channelId || !event.username || !event.editedMessageTs) {
      return;
    }

    if (event.isFromSelf) {
      return;
    }

    const newText = event.newText.trim();
    if (!newText) {
      return;
    }

    const serverTag = `slack:${event.workspaceName ?? event.workspaceId}`;
    const channelName = resolveSlackChannelName(event);

    const arc = buildArc(serverTag, channelName);
    await this.options.history.appendEdit(arc, event.editedMessageTs, newText, event.username);
  }
}

function isSlackMessageEditEvent(event: SlackIncomingEvent): event is SlackMessageEditEvent {
  return event.kind === "message_edit";
}

function buildSlackAttachmentBlock(files: SlackFileAttachment[]): string {
  if (files.length === 0) {
    return "";
  }

  const lines = files
    .map((file, index) => {
      let meta = file.mimetype || file.filetype || "attachment";
      const filename = file.name || file.title;
      if (filename) {
        meta += ` (filename: ${filename})`;
      }
      if (file.size) {
        meta += ` (size: ${file.size})`;
      }

      const url = file.urlPrivate || file.urlPrivateDownload || "";
      return `${index + 1}. ${meta}: ${url}`;
    })
    .filter((line) => line.trim().length > 0);

  if (lines.length === 0) {
    return "";
  }

  return ["[Attachments]", ...lines, "[/Attachments]"].join("\n");
}

function buildSlackSharedMessageBlock(sharedMessages: SlackSharedMessageAttachment[]): string {
  if (sharedMessages.length === 0) {
    return "";
  }

  const lines = sharedMessages.map((msg, index) => {
    const parts: string[] = [];
    if (msg.authorName) {
      parts.push(`From: ${msg.authorName}`);
    }
    // Prefer the rich text, fall back to the plain-text fallback.
    const body = msg.text || msg.fallback || "(no content)";
    parts.push(body);
    if (msg.fromUrl) {
      parts.push(`Source: ${msg.fromUrl}`);
    }
    return `${index + 1}. ${parts.join("\n   ")}`;
  });

  return ["[Forwarded Messages]", ...lines, "[/Forwarded Messages]"].join("\n");
}

function resolveReplyThreadTs(
  roomConfig: RoomConfig,
  event: Pick<SlackMessageEvent, "threadTs" | "messageTs" | "channelType" | "isDirectMessage">,
): string | undefined {
  if (event.threadTs) {
    return event.threadTs;
  }

  if (!event.messageTs) {
    return undefined;
  }

  const replyStartThread = roomConfig.replyStartThread;
  const channelEnabled = replyStartThread?.channel ?? true;
  const dmEnabled = replyStartThread?.dm ?? false;

  if (isDirectMessageChannel(event.channelType, event.isDirectMessage)) {
    return dmEnabled ? event.messageTs : undefined;
  }

  return channelEnabled ? event.messageTs : undefined;
}

function isDirectMessageChannel(channelType: string | undefined, isDirectMessage: boolean | undefined): boolean {
  return channelType === "im" || Boolean(isDirectMessage);
}

function resolveSlackChannelName(
  event: Pick<SlackMessageEvent, "channelId" | "channelName" | "channelType" | "username" | "userId"> |
    Pick<SlackMessageEditEvent, "channelId" | "channelName" | "channelType" | "username" | "userId">,
): string {
  if (event.channelName) {
    return event.channelName;
  }

  if (event.channelType === "im" && event.userId) {
    return `${normalizeName(event.username)}_${event.userId}`;
  }

  return event.channelId;
}

function normalizeDirectContent(content: string, mynick: string, botUserId?: string): string {
  return stripLeadingMention(content, mynick, botUserId);
}

// ── Artifact URL → Slack file upload post-processing ──

/** Text-based MIME types that should be uploaded as string content (Slack renders these as snippets). */
const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".json", ".csv", ".xml", ".html", ".htm",
  ".js", ".ts", ".py", ".sh", ".bash", ".rb", ".rs", ".go",
  ".c", ".cpp", ".h", ".java", ".css", ".scss", ".yaml", ".yml",
  ".toml", ".ini", ".cfg", ".conf", ".log", ".sql", ".diff",
  ".patch", ".svg",
]);

/** Map file extensions to Slack snippet_type for syntax highlighting. */
const SNIPPET_TYPE_BY_EXT: Record<string, string> = {
  ".js": "javascript", ".ts": "javascript", ".py": "python",
  ".rb": "ruby", ".rs": "rust", ".go": "go", ".java": "java",
  ".c": "c", ".cpp": "cpp", ".h": "c", ".cs": "csharp",
  ".sh": "shell", ".bash": "shell",
  ".html": "html", ".htm": "html", ".css": "css", ".scss": "scss",
  ".json": "json", ".yaml": "yaml", ".yml": "yaml", ".xml": "xml",
  ".sql": "sql", ".md": "markdown", ".diff": "diff", ".patch": "diff",
  ".svg": "xml", ".csv": "csv",
};

interface ArtifactMatch {
  /** Full URL as it appears in the text. */
  url: string;
  /** Decoded filename extracted from the URL query string. */
  filename: string;
}

/**
 * Find all artifact viewer URLs in `text` that match the configured base URL.
 * Artifact URLs look like: `https://example.com/artifacts/?FILENAME.ext`
 */
export function findArtifactUrls(text: string, artifactsBaseUrl: string): ArtifactMatch[] {
  const normalizedBase = artifactsBaseUrl.replace(/\/+$/, "");
  // Match the base URL followed by /? and a filename (URL-safe chars)
  const pattern = new RegExp(
    escapeRegExpLocal(normalizedBase) + `/\\?([A-Za-z0-9_.%+-]+)`,
    "g",
  );

  const matches: ArtifactMatch[] = [];
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(text)) !== null) {
    let filename: string;
    try {
      filename = decodeURIComponent(m[1]);
    } catch {
      continue; // malformed percent-encoding: not a valid artifact URL, leave it as-is
    }
    matches.push({ url: m[0], filename });
  }
  return matches;
}

function escapeRegExpLocal(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Post-process an outgoing Slack message: format @-mentions into Slack
 * user-ID links, then replace artifact viewer URLs with file uploads.
 *
 * Both the `processMessageEvent` sendResponse callback and the gateway
 * inject handler call this so the logic isn't duplicated.
 */
export async function postProcessOutgoingSlackMessage(
  text: string,
  channelId: string,
  threadTs: string | undefined,
  sender: SlackSender,
  artifactsConfig: ArtifactsConfig | undefined,
  logger?: Logger,
): Promise<string> {
  let result = sender.formatOutgoingMentions
    ? await sender.formatOutgoingMentions(text)
    : text;

  if (artifactsConfig) {
    result = await replaceArtifactUrlsWithUploads(
      result,
      channelId,
      threadTs,
      artifactsConfig,
      sender,
      logger,
    );
  }

  return result;
}

/**
 * Replace artifact URLs in outgoing text with `[attachment N]` labels and
 * upload the corresponding files as Slack attachments.
 *
 * Returns the rewritten text. On any per-file error, that URL is left as-is.
 */
export async function replaceArtifactUrlsWithUploads(
  text: string,
  channelId: string,
  threadTs: string | undefined,
  artifactsConfig: ArtifactsConfig,
  sender: SlackSender,
  logger?: Logger,
): Promise<string> {
  if (!artifactsConfig.url || !artifactsConfig.path || !sender.uploadFile) {
    return text;
  }

  const matches = findArtifactUrls(text, artifactsConfig.url);
  if (matches.length === 0) {
    return text;
  }

  let result = text;
  let attachmentIndex = 0;

  for (const match of matches) {
    // The filename is percent-decoded from LLM-written (hence user-steerable) text: only a
    // plain basename may be read, or "?..%2Fauth.json" uploads files from outside the
    // artifacts dir. ("." / ".." / NUL fail to read below and keep the URL.)
    if (match.filename !== basename(match.filename)) {
      logger?.warn("Refusing artifact upload for non-basename filename", match.filename);
      continue;
    }
    const filePath = join(artifactsConfig.path, match.filename);
    try {
      const ext = extname(match.filename).toLowerCase();
      const isText = TEXT_EXTENSIONS.has(ext);
      const fileContent = isText ? await readFile(filePath, "utf-8") : await readFile(filePath);

      attachmentIndex += 1;
      const label = `[attachment ${attachmentIndex}: ${match.filename}]`;

      await sender.uploadFile(channelId, fileContent, {
        filename: match.filename,
        title: match.filename,
        threadTs,
        snippetType: isText ? SNIPPET_TYPE_BY_EXT[ext] : undefined,
      });

      result = result.replace(match.url, () => label);
    } catch (err) {
      logger?.warn("Failed to upload artifact as Slack file, keeping URL", match.filename, String(err));
    }
  }

  return result;
}
