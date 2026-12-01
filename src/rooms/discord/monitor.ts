import type { ChatHistoryStore } from "../../history/chat-history-store.js";
import type { RoomConfig } from "../../config/muaddib-config.js";
import { CONSOLE_LOGGER, RuntimeLogWriter, type Logger } from "../../app/logging.js";
import { appendAttachmentBlock, escapeRegExp, normalizeName, nowMonotonicSeconds, requireNonEmptyString, sleep, stripLeadingMention } from "../../utils/index.js";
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
import { DiscordGatewayTransport } from "./transport.js";
import type { ArcEventsWatcher } from "../../events/watcher.js";

const DISCORD_MESSAGE_CONTENT_MAX_CHARS = 2_000;

interface CommandLike {
  handleIncomingMessage: RoomMessageHandler["handleIncomingMessage"];
  cancelProactive?(): void;
}

export interface DiscordAttachment {
  url: string;
  contentType?: string;
  filename?: string;
  size?: number;
}

export interface DiscordMessageEvent {
  kind?: "message";
  guildId?: string;
  guildName?: string;
  channelId: string;
  channelName?: string;
  messageId?: string;
  threadId?: string;
  username: string;
  authorId?: string;
  content: string;
  mynick: string;
  attachments?: DiscordAttachment[];
  botUserId?: string;
  isDirectMessage?: boolean;
  mentionsBot?: boolean;
  isFromSelf?: boolean;
}

export interface DiscordMessageEditEvent {
  kind: "message_edit";
  guildId?: string;
  guildName?: string;
  channelId: string;
  channelName?: string;
  messageId: string;
  username: string;
  content: string;
  isFromSelf?: boolean;
}

export type DiscordIncomingEvent = DiscordMessageEvent | DiscordMessageEditEvent;

export interface DiscordEventSource {
  connect?(): Promise<void>;
  disconnect?(): Promise<void>;
  receiveEvent(): Promise<DiscordIncomingEvent | null>;
}

export interface DiscordSendOptions {
  replyToMessageId?: string;
  mentionAuthor?: boolean;
}

export interface DiscordSendResult {
  messageId?: string;
  content?: string;
}

export interface DiscordSender {
  connect?(): Promise<void>;
  disconnect?(): Promise<void>;
  resolveChannelId?(channelName: string, guildIdentifier?: string): Promise<string>;
  sendMessage(
    channelId: string,
    message: string,
    options?: DiscordSendOptions,
  ): Promise<DiscordSendResult | void>;
  editMessage?(
    channelId: string,
    messageId: string,
    message: string,
  ): Promise<DiscordSendResult | void>;
  setTypingIndicator?(channelId: string): Promise<void>;
  clearTypingIndicator?(channelId: string): Promise<void>;
}

export interface DiscordRoomMonitorOptions {
  roomConfig: RoomConfig;
  ignoreUsers?: string[];
  history: ChatHistoryStore;
  commandHandler: CommandLike;
  eventSource?: DiscordEventSource;
  sender?: DiscordSender;
  onSendRetryEvent?: (event: SendRetryEvent) => void;
  logger?: Logger;
  logWriter?: RuntimeLogWriter;
}

export class DiscordRoomMonitor {
  private readonly logger: Logger;
  private readonly logWriter?: RuntimeLogWriter;

  static async fromRuntime(
    runtime: MuaddibRuntime,
    options?: { gateway?: RoomGateway; eventsWatcher?: ArcEventsWatcher },
  ): Promise<DiscordRoomMonitor[]> {
    const roomConfig = runtime.config.getRoomConfig("discord");
    const enabled = roomConfig.enabled ?? false;
    if (!enabled) {
      return [];
    }

    const token = requireNonEmptyString(
      await runtime.authStorage.getApiKey("discord"),
      "Discord room is enabled but 'discord' API key is missing from auth.json.",
    );

    const commandHandler = new RoomMessageHandler(runtime, "discord", {
      responseCleaner: stripDiscordNickPrefix,
      eventsWatcher: options?.eventsWatcher,
    });
    const transport = new DiscordGatewayTransport({
      token,
      botNameFallback: roomConfig.botName,
    });

    // Register Discord transport on the gateway so events can inject messages.
    if (options?.gateway) {
      const logWriter = runtime.logger;
      options.gateway.register("discord", {
        inject: async (serverTag, channelName, content, options) => {
          const guildName = serverTag.replace(/^discord:/, "");
          const channelId = await transport.resolveChannelId(channelName, guildName);
          const arc = buildArc(serverTag, channelName);
          const threadId = options?.threadId;
          const message: RoomMessage = {
            serverTag,
            channelName,
            arc,
            nick: "event",
            mynick: roomConfig.botName ?? "Muaddib",
            content,
            isDirect: true,
            threadId,
          };
          // If the event targets a thread, send to the thread channel directly.
          const targetChannelId = threadId ?? channelId;
          const run = async (): Promise<void> => {
            await commandHandler.executeEvent(message, async (text) => {
              await transport.sendMessage(targetChannelId, text);
            });
          };
          await logWriter.withMessageContext({ arc, nick: "event", message: content }, run);
        },
        send: async (serverTag, channelName, text) => {
          const guildName = serverTag.replace(/^discord:/, "");
          const channelId = await transport.resolveChannelId(channelName, guildName);
          await transport.sendMessage(channelId, text);
        },
      });
    }

    return [
      new DiscordRoomMonitor({
        roomConfig,
        ignoreUsers: roomConfig.command?.ignoreUsers?.map(String),
        history: runtime.history,
        commandHandler,
        eventSource: transport,
        sender: transport,
        onSendRetryEvent: createSendRetryEventLogger(
          runtime.logger.getLogger("muaddib.send-retry.discord"),
        ),
        logger: runtime.logger.getLogger("muaddib.rooms.discord.monitor"),
        logWriter: runtime.logger,
      }),
    ];
  }

  constructor(private readonly options: DiscordRoomMonitorOptions) {
    this.logger = options.logger ?? CONSOLE_LOGGER;
    this.logWriter = options.logWriter;
  }

  async run(): Promise<void> {
    if (!this.options.eventSource) {
      this.logger.warn("Discord monitor has no event source; skipping run.");
      return;
    }

    const senderIsEventSource = Object.is(this.options.sender, this.options.eventSource);
    const reconnect = this.options.roomConfig.reconnect;

    this.logger.info("Discord monitor starting.");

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
                "Discord monitor received null event (graceful shutdown signal); stopping without reconnect.",
              );
              return;
            }

            inFlightEvents.add(
              (isDiscordMessageEditEvent(event)
                ? this.processMessageEditEvent(event)
                : this.processMessageEvent(event)
              ).catch((error) => {
                this.logger.error("Discord monitor failed to process event; continuing", error);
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
            "Discord monitor receive loop failed; reconnecting",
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
      this.logger.info("Discord monitor stopped.");
    }
  }

  async processMessageEvent(event: DiscordMessageEvent): Promise<void> {
    this.logger.debug(
      "Received Discord message",
      `channelId=${event.channelId}`,
      `messageId=${event.messageId ?? "<unknown>"}`,
      `textLength=${event.content.length}`,
      `attachments=${event.attachments?.length ?? 0}`,
    );

    if (!event.channelId || !event.username || !event.mynick) {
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
    const baseContent = normalizeDiscordEmoji(event.content).trim();
    const directOrPassiveContent = isDirect
      ? normalizeDirectContent(baseContent, event.mynick, event.botUserId)
      : baseContent;
    const attachmentBlock = buildDiscordAttachmentBlock(event.attachments ?? []);
    const cleanedContent = appendAttachmentBlock(directOrPassiveContent, attachmentBlock);

    if (!cleanedContent) {
      return;
    }

    const serverTag = event.guildName
      ? `discord:${event.guildName}`
      : event.guildId
        ? `discord:${event.guildId}`
        : "discord:_DM";

    const userIdentifier = event.authorId ? `${normalizeName(event.username)}_${event.authorId}` : undefined;
    const userAllowlist = this.options.roomConfig.userAllowlist;
    const trusted = userAllowlist && userAllowlist.length > 0
      ? matchPlatformAllowlist(userIdentifier, userAllowlist)
      : undefined;
    if (trusted === false && isDirect) {
      // Log the copy-paste-ready identifier so an operator can add it to userAllowlist.
      this.logger.info(
        "Untrusted direct Discord message; add to userAllowlist to grant access",
        `userIdentifier=${userIdentifier ?? "<unknown>"}`,
        `nick=${event.username}`,
      );
    }

    const channelName = event.channelName ?? event.channelId;
    const message: RoomMessage = {
      serverTag,
      channelName,
      arc: buildArc(serverTag, channelName),
      nick: event.username,
      userId: event.authorId,
      mynick: event.mynick,
      content: cleanedContent,
      isDirect,
      isPrivate: Boolean(event.isDirectMessage),
      trusted,
      // Preserve the mention context for history and LLM (e.g. "@MuaddibLLM keeppandoraopen.org").
      // Only set for channel mentions (not DMs where there is no mention to preserve).
      originalContent: event.mentionsBot && !event.isDirectMessage
        ? `@${event.mynick} ${cleanedContent}`
        : undefined,
      platformId: event.messageId,
      threadId: event.threadId,
    };

    const sender = this.options.sender;
    const replyEditDebounceSeconds = this.options.roomConfig.replyEditDebounceSeconds ?? 15;
    let lastReplyMessageId: string | undefined;
    let lastReplyText: string | undefined;
    let lastReplyAtSeconds: number | undefined;

    const breakEditChain = () => {
      lastReplyAtSeconds = undefined;
    };

    const handleIncoming = async (onResponseComplete?: () => Promise<void>): Promise<void> => {
      await this.options.commandHandler.handleIncomingMessage(message, {
        onSteered: breakEditChain,
        onResponseComplete,
        sendResponse: sender
          ? async (text, sendOptions) => {
              const nowSeconds = nowMonotonicSeconds();

              if (
                !sendOptions?.forceNewMessage &&
                sender.editMessage &&
                lastReplyMessageId &&
                lastReplyAtSeconds !== undefined &&
                nowSeconds - lastReplyAtSeconds < replyEditDebounceSeconds
              ) {
                const combined = lastReplyText ? `${lastReplyText}\n${text}` : text;

                if (combined.length <= DISCORD_MESSAGE_CONTENT_MAX_CHARS) {
                  const targetMessageId = lastReplyMessageId;

                  const editResult = await sendWithRetryResult<DiscordSendResult>(
                    event.channelId,
                    "discord",
                    this.options.onSendRetryEvent,
                    async () => await sender.editMessage!(event.channelId, targetMessageId, combined),
                  );

                  if (editResult?.messageId) {
                    lastReplyMessageId = editResult.messageId;
                  }
                  lastReplyText = combined;
                  lastReplyAtSeconds = nowSeconds;
                  return { platformId: lastReplyMessageId, isEdit: true, combinedContent: combined };
                }

                this.logger.info(
                  "Skipping Discord reply edit because combined content exceeds platform limit",
                  `chars=${combined.length}`,
                  `max_chars=${DISCORD_MESSAGE_CONTENT_MAX_CHARS}`,
                );
              }

              const replyToMessageId = lastReplyMessageId ?? event.messageId;

              const sendResult = await sendWithRetryResult<DiscordSendResult>(
                event.channelId,
                "discord",
                this.options.onSendRetryEvent,
                async () =>
                  await sender.sendMessage(event.channelId, text, {
                    replyToMessageId,
                    mentionAuthor: Boolean(replyToMessageId && !lastReplyMessageId),
                  }),
              );

              if (sendResult?.messageId) {
                lastReplyMessageId = sendResult.messageId;
              }
              lastReplyText = text;
              lastReplyAtSeconds = nowSeconds;
              return { platformId: lastReplyMessageId };
            }
          : undefined,
      });
    };

    if (!isDirect) {
      await handleIncoming();
      return;
    }

    const arc = message.arc;
    const runDirectMessage = async (): Promise<void> => {
      this.logger.debug("Processing direct Discord message", `arc=${arc}`, `nick=${message.nick}`);
      await this.withTypingIndicator(event.channelId, handleIncoming);
    };

    if (this.logWriter) {
      await this.logWriter.withMessageContext({ arc, nick: message.nick, message: message.content }, runDirectMessage);
    } else {
      await runDirectMessage();
    }
  }

  private async withTypingIndicator(
    channelId: string,
    run: (stopTyping?: () => Promise<void>) => Promise<void>,
  ): Promise<void> {
    const sender = this.options.sender;
    if (!sender?.setTypingIndicator) {
      await run();
      return;
    }

    await sender.setTypingIndicator(channelId);
    const refreshTimer = setInterval(() => {
      void sender.setTypingIndicator?.(channelId).catch((error) => {
        this.logger.warn("Discord typing indicator refresh failed", error);
      });
    }, 7_000);

    let stopped = false;
    const stopTyping = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      clearInterval(refreshTimer);
      await sender.clearTypingIndicator?.(channelId);
    };

    try {
      await run(stopTyping);
    } finally {
      // Also covers builtins, early returns, and errors before generation completes.
      await stopTyping();
    }
  }

  async processMessageEditEvent(event: DiscordMessageEditEvent): Promise<void> {
    if (!event.channelId || !event.username || !event.messageId) {
      return;
    }

    if (event.isFromSelf) {
      return;
    }

    const newContent = normalizeDiscordEmoji(event.content).trim();
    if (!newContent) {
      return;
    }

    const serverTag = event.guildName
      ? `discord:${event.guildName}`
      : event.guildId
        ? `discord:${event.guildId}`
        : "discord:_DM";

    const arc = buildArc(serverTag, event.channelName ?? event.channelId);
    await this.options.history.appendEdit(arc, event.messageId, newContent, event.username);
  }
}

function isDiscordMessageEditEvent(event: DiscordIncomingEvent): event is DiscordMessageEditEvent {
  return event.kind === "message_edit";
}

/** Strip custom Discord emoji markup to plain :name: form. */
export function normalizeDiscordEmoji(content: string): string {
  if (!content) {
    return content;
  }

  return content.replace(/<a?:([0-9A-Za-z_]+):\d+>/g, ":$1:");
}

function buildDiscordAttachmentBlock(attachments: DiscordAttachment[]): string {
  if (attachments.length === 0) {
    return "";
  }

  const lines = attachments
    .map((attachment, index) => {
      let meta = attachment.contentType || "attachment";
      if (attachment.filename) {
        meta += ` (filename: ${attachment.filename})`;
      }
      if (attachment.size) {
        meta += ` (size: ${attachment.size})`;
      }

      return `${index + 1}. ${meta}: ${attachment.url}`;
    })
    .filter((line) => line.trim().length > 0);

  if (lines.length === 0) {
    return "";
  }

  return ["[Attachments]", ...lines, "[/Attachments]"].join("\n");
}

function normalizeDirectContent(content: string, mynick: string, botUserId?: string): string {
  // Discord mentions use <@ID> or <@!ID> (nickname mention).
  const mentionFragment = botUserId ? `<@!?${escapeRegExp(botUserId)}>` : undefined;
  return normalizeDiscordEmoji(stripLeadingMention(content, mynick, botUserId, mentionFragment));
}

/**
 * Response cleaner: strips a leading "nick:" prefix from LLM responses.
 * Matches Python's `_strip_nick_prefix` behavior.
 */
function stripDiscordNickPrefix(text: string, nick: string): string {
  const cleaned = text.trimStart();
  const prefix = `${nick}:`;
  if (cleaned.toLowerCase().startsWith(prefix.toLowerCase())) {
    const stripped = cleaned.slice(prefix.length).trimStart();
    return stripped || text;
  }
  return text;
}
