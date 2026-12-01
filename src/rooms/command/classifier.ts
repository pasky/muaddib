import type { Message } from "@earendil-works/pi-ai";

import { NOOP_LOGGER, type Logger } from "../../app/logging.js";
import { PiAiModelAdapter } from "../../models/pi-ai-model-adapter.js";
import { messageText } from "../../utils/index.js";
import { responseText as extractResponseText } from "../../agent/message.js";
import type { CommandConfig } from "./resolver.js";
import { LLM_CALL_TYPE } from "../../cost/llm-call-type.js";

export interface ModeClassifierOptions {
  modelAdapter: PiAiModelAdapter;
  logger?: Logger;
}

export function createModeClassifier(
  commandConfig: CommandConfig,
  options: ModeClassifierOptions,
): (context: Message[]) => Promise<string> {
  const adapter = options.modelAdapter;
  const logger = options.logger ?? NOOP_LOGGER;

  return async (context: Message[]): Promise<string> => {
    const fallbackLabel =
      commandConfig.modeClassifier.fallbackLabel ??
      Object.keys(commandConfig.modeClassifier.labels)[0];

    if (context.length === 0) {
      logger.error("Error classifying mode", "context is empty");
      return fallbackLabel;
    }

    try {
      const currentMessage = extractCurrentMessage(context[context.length - 1]);
      const labels = Object.keys(commandConfig.modeClassifier.labels);
      const classifierPrompt =
        commandConfig.modeClassifier.prompt ??
        `Analyze the latest message and pick exactly one label: ${labels.join(", ")}. Message: {message}`;

      // Function replacer: a string replacement would expand $&, $` and $' found in user text.
      const prompt = classifierPrompt.replace("{message}", () => currentMessage);

      const response = await adapter.completeSimple(
        commandConfig.modeClassifier.model,
        {
          messages: context,
          systemPrompt: `${prompt}\n\nReturn exactly one classifier label token. No explanation. If uncertain, pick the best label.`,
        },
        {
          callType: LLM_CALL_TYPE.MODE_CLASSIFIER,
          logger,
          streamOptions: { reasoning: "minimal" },
        },
      );

      const classifierResponse = extractResponseText(response, " ");
      const normalizedText = classifierResponse.toUpperCase();

      // Try exact match first (the prompt asks for exactly one token).
      for (const label of labels) {
        if (normalizedText === label.toUpperCase()) {
          return label;
        }
      }

      // Fall back to whole-word boundary matching.
      let bestLabel = fallbackLabel;
      let bestCount = 0;
      for (const label of labels) {
        const pattern = new RegExp(`\\b${label.toUpperCase()}\\b`, "g");
        const count = (normalizedText.match(pattern) ?? []).length;
        if (count > bestCount) {
          bestLabel = label;
          bestCount = count;
        }
      }

      if (bestCount === 0) {
        logger.warn("Invalid mode classification response", `response=${classifierResponse}`);
        return fallbackLabel;
      }

      return bestLabel;
    } catch (error) {
      logger.error("Error classifying mode", error);
      return fallbackLabel;
    }
  };
}

/** The latest message's text without its "[ts] <nick>" prefix and <meta> annotations. */
export function extractCurrentMessage(message: Message): string {
  const text = messageText(message);
  // Strip <meta>...</meta> annotations before extracting the IRC nick payload.
  const cleaned = text.replace(/\n?<meta>.*?<\/meta>/gs, "");
  // Anchor on the leading "[ts] <nick>" tag and keep all following lines; an unanchored
  // single-line match would latch onto a later "<tag>" in a multiline message and drop the rest.
  const match = cleaned.match(/^[^<\n]*<[^>\n]+>\s*([\s\S]*)$/);
  return match ? match[1].trim() : cleaned;
}
