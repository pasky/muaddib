/** Shared mechanics for offline replays of Muaddib logs. */
import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { createStubAssistantFields } from "../src/history/chat-history-store.js";

export interface DatasetMessage {
  role: "user" | "assistant";
  text: string;
}

export function toMessages(ex: { messages: DatasetMessage[] }): Message[] {
  return ex.messages.map((m): Message =>
    m.role === "user"
      ? { role: "user", content: m.text, timestamp: 0 }
      : { role: "assistant", content: [{ type: "text", text: m.text }], ...createStubAssistantFields(), timestamp: 0 },
  );
}

export function seededOrder<T extends { id: string }>(examples: T[], seed: string): T[] {
  const keyed = examples.map((ex) => ({
    ex,
    key: createHash("sha1").update(seed + ex.id).digest("hex"),
  }));
  keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return keyed.map(({ ex }) => ex);
}

export interface LlmIoBlock {
  kind: "payload" | "response";
  callType: string;
  json: Record<string, unknown>;
  /** 0-based line index of the block header in the log file. */
  line: number;
}

const LLM_IO_HEADER = /llm_io (payload|response) (\w+) \{$/;

/**
 * Parse `llm_io payload/response <callType> {...}` blocks out of a muaddib
 * debug log. The JSON body is pretty-printed with 2-space indent, so the
 * closing `}` at column 0 terminates a block.
 */
export function parseLlmIoBlocks(logText: string): LlmIoBlock[] {
  const lines = logText.split("\n");
  const blocks: LlmIoBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = LLM_IO_HEADER.exec(lines[i]);
    if (!m) continue;
    const headerLine = i;
    const body = ["{"];
    i++;
    while (i < lines.length && lines[i] !== "}") {
      body.push(lines[i]);
      i++;
    }
    body.push("}");
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(body.join("\n")) as Record<string, unknown>;
    } catch {
      continue; // truncated/corrupt block — skip
    }
    blocks.push({ kind: m[1] as "payload" | "response", callType: m[2], json, line: headerLine });
  }
  return blocks;
}
