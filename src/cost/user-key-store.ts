import { existsSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";

import { loadCredentialsFile, saveCredentialsFile } from "../auth/auth-store.js";
import { buildArc, type RoomMessage } from "../rooms/message.js";
import { normalizeName } from "../utils/index.js";

export interface ParsedSetKeyArgs {
  provider: string;
  key: string | null;
}

type UserIdentity = Pick<RoomMessage, "serverTag" | "nick" | "userId">;

/**
 * Per-user arc for BYOK keys, budgets and cost ledgers. Where there is a platform user ID
 * (Discord/Slack, whose display names are user-chosen and non-unique) it is named
 * `<displayName>_<id>` like DM arcs, but owned by the ID: see adoptRenamedUserArc.
 */
export function buildUserArc(message: UserIdentity): string {
  return buildArc(message.serverTag, message.userId ? `${normalizeName(message.nick)}_${message.userId}` : message.nick);
}

/**
 * After a display-name change, move the user's existing per-user dir (found by its `_<id>`
 * suffix; IDs contain no "_") to the new name, so renaming neither loses saved keys nor
 * resets the free-tier budget.
 */
export function adoptRenamedUserArc(muaddibHome: string, message: UserIdentity): void {
  if (!message.userId) return;
  const usersDir = join(muaddibHome, "users");
  const userArc = buildUserArc(message);
  if (!existsSync(usersDir) || existsSync(join(usersDir, userArc))) return;
  const serverPrefix = buildArc(message.serverTag, "");
  const previous = readdirSync(usersDir)
    .find((name) => name.startsWith(serverPrefix) && name.endsWith(`_${message.userId}`));
  if (previous) renameSync(join(usersDir, previous), join(usersDir, userArc));
}

export function parseSetKeyArgs(queryText: string): ParsedSetKeyArgs | null {
  const trimmed = queryText.trim();
  if (!trimmed) {
    return null;
  }

  const [providerToken, ...rest] = trimmed.split(/\s+/);
  if (!providerToken) {
    return null;
  }

  const key = rest.join(" ").trim();
  return {
    provider: providerToken,
    key: key || null,
  };
}

/**
 * Users may only store plain key tokens: operator auth.json values starting with `!`
 * run as shell commands and `$NAME` expands env vars (auth-store.ts), so a user key
 * must never be able to take that shape, whichever store ends up reading it.
 */
export function isPlainApiKey(key: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(key);
}

export class UserKeyStore {
  constructor(private readonly muaddibHome: string) {}

  getOpenRouterKey(userArc: string): string | null {
    const credential = this.load(userArc).openrouter;
    if (!credential) {
      return null;
    }
    if (credential.type !== "api_key") {
      throw new Error(`users/${userArc}/auth.json openrouter credential must be an api_key.`);
    }
    return credential.key ?? null;
  }

  setOpenRouterKey(userArc: string, key: string): void {
    if (!isPlainApiKey(key)) {
      throw new Error("User OpenRouter keys must be plain [A-Za-z0-9_-] tokens.");
    }
    const data = this.load(userArc);
    data.openrouter = { type: "api_key", key };
    saveCredentialsFile(this.pathFor(userArc), data);
  }

  clearOpenRouterKey(userArc: string): void {
    const data = this.load(userArc);
    if (!("openrouter" in data)) {
      return;
    }
    delete data.openrouter;
    saveCredentialsFile(this.pathFor(userArc), data);
  }

  private pathFor(userArc: string): string {
    return join(this.muaddibHome, "users", userArc, "auth.json");
  }

  private load(userArc: string) {
    try {
      return loadCredentialsFile(this.pathFor(userArc));
    } catch (error) {
      throw new Error(
        `Failed to load users/${userArc}/auth.json: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
}
