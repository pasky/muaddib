import { describe, expect, it, vi } from "vitest";
import type { Message } from "@earendil-works/pi-ai";

import { createModeClassifier } from "../src/rooms/command/classifier.js";
import { createStubAssistantFields } from "../src/history/chat-history-store.js";

function userMsg(content: string): Message {
  return { role: "user", content, timestamp: 0 };
}

function assistantMsg(content: string): Message {
  return { role: "assistant", content: [{ type: "text", text: content }], ...createStubAssistantFields(), timestamp: 0 };
}

const commandConfig = {
  historySize: 40,
  modes: {
    serious: {
      model: "openai:gpt-4o-mini",
      triggers: {
        "!s": {},
      },
    },
  },
  modeClassifier: {
    model: "openai:gpt-4o-mini",
    labels: {
      EASY_SERIOUS: "!s",
      SARCASTIC: "!d",
    },
    fallbackLabel: "EASY_SERIOUS",
    prompt: "Classify: {message}",
  },
};

describe("createModeClassifier", () => {
  it("returns best label and maps user/assistant roles correctly", async () => {
    let seenMessages: any[] = [];

    const modelAdapter = {
      completeSimple: vi.fn(async (_modelSpec: string, context: { messages: any[] }) => {
        seenMessages = context.messages;
        return {
          role: "assistant",
          content: [{ type: "text", text: "SARCASTIC" }],
          api: "openai-completions",
          provider: "openai",
          model: "gpt-4o-mini",
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now(),
        };
      }),
    } as any;

    const classifier = createModeClassifier(commandConfig as any, {
      modelAdapter,
    });

    const label = await classifier([
      userMsg("<nick> hello"),
      assistantMsg("<bot> hi there"),
      userMsg("<nick> tell joke"),
    ]);
    expect(label).toBe("SARCASTIC");

    // Verify roles are properly mapped (not all forced to "user")
    expect(seenMessages).toHaveLength(3);
    expect(seenMessages[0].role).toBe("user");
    expect(seenMessages[1].role).toBe("assistant");
    expect(seenMessages[2].role).toBe("user");
  });

  it("strips <meta> annotations before extracting current message", async () => {
    let seenSystemPrompt = "";

    const modelAdapter = {
      completeSimple: vi.fn(async (_modelSpec: string, context: { systemPrompt?: string }) => {
        seenSystemPrompt = context.systemPrompt ?? "";
        return {
          role: "assistant",
          content: [{ type: "text", text: "EASY_SERIOUS" }],
          api: "openai-completions",
          provider: "openai",
          model: "gpt-4o-mini",
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now(),
        };
      }),
    } as any;

    const classifier = createModeClassifier(commandConfig as any, {
      modelAdapter,
    });

    await classifier([
      userMsg("<nick> some earlier msg"),
      userMsg("[19:07] <IceToCool> I might get DangerGirl to help me!\n<meta>(My response to this message is already in progress.)</meta>"),
    ]);

    // Should extract IceToCool's actual message, not the <meta> content
    expect(seenSystemPrompt).toContain("I might get DangerGirl to help me!");
    expect(seenSystemPrompt).not.toContain("already in progress");
  });

  it("uses configured classifier prompt with message substitution", async () => {
    let seenSystemPrompt = "";

    const modelAdapter = {
      completeSimple: vi.fn(async (_modelSpec: string, context: { systemPrompt?: string }) => {
        seenSystemPrompt = context.systemPrompt ?? "";
        return {
          role: "assistant",
          content: [{ type: "text", text: "EASY_SERIOUS" }],
          api: "openai-completions",
          provider: "openai",
          model: "gpt-4o-mini",
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now(),
        };
      }),
    } as any;

    const classifier = createModeClassifier(commandConfig as any, {
      modelAdapter,
    });

    await classifier([userMsg("<nick> tell joke")]);

    expect(seenSystemPrompt).toContain("Classify: tell joke");
    expect(seenSystemPrompt).toContain("exactly one classifier label token");

    // Multiline: a later <tag> must not be mistaken for the nick prefix.
    await classifier([userMsg("[22:37] <pasky> please analyze deeply\nsee the <div> tag here")]);
    expect(seenSystemPrompt).toContain("Classify: please analyze deeply\nsee the <div> tag here");

    // User text is substituted literally, not as a replacement pattern.
    await classifier([userMsg("<nick> costs $& and $' here")]);
    expect(seenSystemPrompt).toContain("Classify: costs $& and $' here");
  });

  it("logs warning when classifier response does not contain any known labels", async () => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const modelAdapter = {
      completeSimple: vi.fn(async () => ({
        role: "assistant",
        content: [{ type: "text", text: "not-a-label" }],
        api: "openai-completions",
        provider: "openai",
        model: "gpt-4o-mini",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      })),
    } as any;

    const classifier = createModeClassifier(commandConfig as any, {
      logger,
      modelAdapter,
    });

    const label = await classifier([userMsg("hello")]);

    expect(label).toBe("EASY_SERIOUS");
    expect(logger.warn).toHaveBeenCalledWith(
      "Invalid mode classification response",
      "response=not-a-label",
    );
  });

  it("falls back when completion fails and logs error severity", async () => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const modelAdapter = {
      completeSimple: vi.fn(async () => {
        throw new Error("failure");
      }),
    } as any;

    const classifier = createModeClassifier(commandConfig as any, {
      logger,
      modelAdapter,
    });

    const label = await classifier([userMsg("hello")]);
    expect(label).toBe("EASY_SERIOUS");
    expect(logger.error).toHaveBeenCalledWith("Error classifying mode", expect.any(Error));
  });
});
