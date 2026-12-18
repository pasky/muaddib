/**
 * Centralized helpers for narrowing and extracting content from AgentMessage.
 *
 * pi-ai provides discriminated unions (TextContent, ThinkingContent, ToolCall)
 * on AssistantMessage.content, but AgentMessage is a wider union.  These guards
 * and extractors eliminate the repeated `as` casts and inline
 * `.filter(b => b.type === "text").map(b => b.text).join()` pattern that was
 * duplicated across ~10 files.
 */

import type { AssistantMessage, TextContent, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

// ── Type guards ──

export function isAssistantMessage(msg: AgentMessage): msg is AssistantMessage {
  return (msg as { role: string }).role === "assistant";
}

export function isToolResultMessage(msg: AgentMessage): msg is ToolResultMessage {
  return (msg as { role: string }).role === "toolResult";
}

export function isTextContent(block: { type: string }): block is TextContent {
  return block.type === "text";
}

export function isToolCall(block: { type: string }): block is ToolCall {
  return block.type === "toolCall";
}

// ── Content extractors ──

/** Extract joined, trimmed text from an AssistantMessage's content blocks. */
export function responseText(response: AssistantMessage, sep = "\n"): string {
  return response.content
    .filter(isTextContent)
    .map((b) => b.text)
    .join(sep)
    .trim();
}

/** Strip echoed context before room delivery or evaluation of a replay. */
export function stripResponsePrefixes(text: string): string {
  return text
    .trim()
    // Strip echoed IRC-style context prefixes such as:
    //   "[12:34] <SomeUser>"
    //   "[claude-sonnet-4] !s <SomeUser>"
    //   "[15:00] <Bot> !q <User>"
    .replace(/^(?:\s*(?:\[[^\]]+\]\s*)?(?:![A-Za-z][\w-]*\s+)?(?:\[?\d{1,2}:\d{2}\]?\s*)?(?:<[^>]+>))*\s*/iu, "")
    // Strip bare command-dispatch echoes like "!d caster:" or "!d caster,"
    // while requiring the nick part so legitimate "!something" responses survive.
    .replace(/^![A-Za-z]\s+\S+[,:]\s*/u, "")
    // Strip bare leading timestamps echoed from Slack/Discord-style context.
    .replace(/^\[?\d{1,2}:\d{2}\]?\s+/u, "");
}

/**
 * Extract inline <thinking> blocks from raw model text, returning the visible
 * remainder and the joined thinking content. Must run on raw text *before*
 * cleanResponseText() (command-executor.ts), whose IRC nick-strip regex would
 * eat a leading `<thinking>` as if it were `<SomeUser>` and leak the
 * reasoning body. Tags are matched case-insensitively with optional inner
 * whitespace. An unclosed `<thinking>` that opens a line swallows to end of
 * text (silence beats leaking); an unclosed one mid-line is prose quoting the
 * tag ("the <thinking> strip") and stays visible, since swallowing it cut
 * real answers short. Text preceding an unmatched `</thinking>` is treated as
 * reasoning too (its opener was in an earlier chunk).
 */
export function extractThinking(text: string): { text: string; thinking: string } {
  const parts: string[] = [];
  const capture = (block: string): string => {
    const inner = block.replace(/<\s*\/?\s*thinking\s*>/gi, "").trim();
    if (inner) parts.push(inner);
    return "";
  };
  const visible = text
    .replace(/<\s*thinking\s*>[\s\S]*?<\s*\/\s*thinking\s*>/gi, capture)
    .replace(/^[ \t]*<\s*thinking\s*>[\s\S]*$/im, capture)
    // Anything left before a stray closer belongs to the thinking block too.
    .replace(/^[\s\S]*<\s*\/\s*thinking\s*>/i, capture)
    .trim();
  return { text: visible, thinking: parts.join("\n") };
}

/**
 * Extract `<status>...</status>` progress notes from raw model text. The
 * progress nudge asks for the one-line status in this tag precisely so the
 * runner can decide by itself whether it is deliverable: a status belongs to a
 * turn that goes on to call tools, and must be dropped when the model glues it
 * in front of its final answer.
 *
 * Deliberately narrow, because unlike <thinking> this tag is only requested
 * situationally (by the progress nudge) while parsing runs on every response:
 * only a *leading, closed* block counts. A stray `</status>`, an unclosed
 * opener, or `<status>` inside a sentence therefore never swallows an answer -
 * the worst case is a visible tag, not a lost message. `matched` reports
 * whether such a block was present, so empty tags are stripped, not leaked.
 *
 * Known and accepted tradeoff: an answer that *opens* with literal `<status>`
 * XML ("<status>pending</status> means the job is queued") is read as the
 * protocol and loses that fragment. Requiring the closer to end a line would
 * avoid it, but would also miss the common contiguous form
 * (`<status>note</status>answer`), i.e. the actual bug this protocol exists to
 * kill - so the rare quoting case loses.
 */
export function extractStatus(text: string): { text: string; status: string; matched: boolean } {
  // Closed leading <thinking> blocks are transparent here (models routinely
  // emit inline reasoning first) but are preserved in the returned text, since
  // extractThinking() runs later and persists them as internal monologue.
  const leading = /^(\s*(?:<\s*thinking\s*>[\s\S]*?<\s*\/\s*thinking\s*>\s*)*)<\s*status\s*>([\s\S]*?)<\s*\/\s*status\s*>/i
    .exec(text);
  if (!leading) return { text, status: "", matched: false };
  const preserved = leading[1] ?? "";
  return {
    text: (preserved + text.slice(leading[0].length)).trim(),
    status: (leading[2] ?? "").trim(),
    matched: true,
  };
}

/** The "stay silent" sentinel: NULL, optionally quoted, any case. */
export function isNullSentinel(text: string): boolean {
  const trimmed = text.trim();
  const unquoted = trimmed.replace(/^["'`]|["'`]$/g, "").trim();
  return /^null$/iu.test(unquoted);
}
