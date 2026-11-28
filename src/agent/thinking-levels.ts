import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

/** All thinking levels, from least to most effort. */
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/** `level`, lowered to `cap` if it is above it. */
export function capThinkingLevel(level: ThinkingLevel, cap: ThinkingLevel): ThinkingLevel {
  return THINKING_LEVELS.indexOf(level) > THINKING_LEVELS.indexOf(cap) ? cap : level;
}
