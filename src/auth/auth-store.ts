import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type {
  Credential,
  CredentialInfo,
  CredentialStore,
  ModelAuth,
  ModelsStore,
  ModelsStoreEntry,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";

import { NOOP_LOGGER, type Logger } from "../app/logging.js";
import type { SubscriptionsConfig } from "../config/muaddib-config.js";
import { resolveMuaddibPath } from "../config/paths.js";
import { currentCostSpan } from "../cost/cost-span.js";
import { modelCatalog, piAiModels } from "../models/pi-ai-models.js";

export type CredentialData = Record<string, Credential>;

/** Load an auth.json-style credential file. Throws on malformed content. */
export function loadCredentialsFile(path: string): CredentialData {
  if (!existsSync(path)) {
    return {};
  }
  const raw = readFileSync(path, "utf8");
  if (!raw.trim()) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // V8's JSON errors quote the surrounding text, which here is credentials.
    throw new Error(`Failed to parse ${path}: not valid JSON.`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Failed to parse ${path}: expected a JSON object of provider credentials.`);
  }
  return parsed as CredentialData;
}

/** Atomically write an auth.json-style credential file (0600, tmp+rename). */
export function saveCredentialsFile(path: string, data: CredentialData): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmpPath, path);
}

function toCredentialInfos(data: CredentialData): CredentialInfo[] {
  return Object.entries(data).map(([providerId, credential]) => ({ providerId, type: credential.type }));
}

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

/**
 * Resolve a configured api_key value the way pi's removed AuthStorage did:
 * `!command` executes a shell command (10s timeout, trimmed stdout), and
 * `$NAME`/`${NAME}` templates resolve from `credential.env` then
 * `process.env` (`$$`/`$!` escape a literal `$`/`!`). Returns undefined when
 * a command fails or a referenced env var is unset, which callers treat as
 * "not configured".
 */
function resolveConfigValue(value: string, env?: Record<string, string>): string | undefined {
  if (value.startsWith("!")) {
    try {
      const output = execSync(value.slice(1), { encoding: "utf-8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
      return output.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  let resolved = "";
  let index = 0;
  while (index < value.length) {
    const dollarIndex = value.indexOf("$", index);
    if (dollarIndex < 0) {
      resolved += value.slice(index);
      break;
    }
    resolved += value.slice(index, dollarIndex);
    const nextChar = value[dollarIndex + 1];
    if (nextChar === "$" || nextChar === "!") {
      resolved += nextChar;
      index = dollarIndex + 2;
      continue;
    }
    let name: string | undefined;
    if (nextChar === "{") {
      const endIndex = value.indexOf("}", dollarIndex + 2);
      const candidate = endIndex >= 0 ? value.slice(dollarIndex + 2, endIndex) : undefined;
      if (candidate !== undefined && ENV_VAR_NAME_RE.test(candidate)) {
        name = candidate;
        index = endIndex + 1;
      }
    } else {
      const match = value.slice(dollarIndex + 1).match(ENV_VAR_NAME_PREFIX_RE);
      if (match) {
        name = match[0];
        index = dollarIndex + 1 + match[0].length;
      }
    }
    if (name === undefined) {
      resolved += "$";
      index = dollarIndex + 1;
      continue;
    }
    const envValue = env?.[name] || process.env[name] || undefined;
    if (envValue === undefined) {
      return undefined;
    }
    resolved += envValue;
  }
  return resolved;
}

/** Apply configured-value resolution to a stored api_key credential on read. */
function resolveCredentialKey(credential: Credential | undefined): Credential | undefined {
  if (credential?.type !== "api_key" || credential.key === undefined) {
    return credential;
  }
  return { ...credential, key: resolveConfigValue(credential.key, credential.env as Record<string, string> | undefined) };
}

/** How long a writer waits for another process's auth.json lock, and when that lock counts as stale. */
const AUTH_FILE_LOCK_STALE_MS = 30_000;

/**
 * pi-ai CredentialStore backed by an auth.json file.
 *
 * Read-modify-writes hold a `proper-lockfile` lock on the file, the same lock
 * pi's own auth.json store takes, so concurrent muaddib processes (the service
 * plus a cli:message run) and pi itself sharing a file cannot race an OAuth
 * refresh and lose a rotated refresh token.
 */
class FileCredentialStore implements CredentialStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string) {}

  /** Serialize writes in-process through a promise chain, and across processes through the file lock. */
  private withLock<T>(task: (data: CredentialData) => Promise<{ result: T; next?: CredentialData }>): Promise<T> {
    const run = async (): Promise<T> => {
      // The lock needs the file to exist. Appending nothing creates it without
      // truncating a concurrent creator's content, and through a dangling symlink.
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(this.path, "", { flag: "a", mode: 0o600 });
      // Lock and write the resolved file, so a symlinked auth.json stays a symlink.
      const target = realpathSync(this.path);
      let compromised: Error | undefined;
      const release = await lockfile.lock(target, {
        stale: AUTH_FILE_LOCK_STALE_MS,
        // pi's synchronous lock takes over locks untouched for 10s (proper-lockfile's default stale).
        update: 3_000,
        retries: { retries: 25, factor: 1.5, minTimeout: 20, maxTimeout: 2_000, randomize: true },
        onCompromised: (error) => {
          compromised = error;
        },
      });
      try {
        const { result, next } = await task(loadCredentialsFile(target));
        if (compromised) {
          throw new Error(`Lost the lock on ${target}`, { cause: compromised });
        }
        if (next) {
          saveCredentialsFile(target, next);
        }
        return result;
      } finally {
        // Releasing a compromised lock fails too; the task already reported that.
        await release().catch((error: unknown) => {
          if (!compromised) {
            throw error;
          }
        });
      }
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }

  async read(providerId: string): Promise<Credential | undefined> {
    return resolveCredentialKey(loadCredentialsFile(this.path)[providerId]);
  }

  /** The stored, unresolved credential, read under the lock: pi rewrites its auth.json in place. */
  async readRawLocked(providerId: string): Promise<Credential | undefined> {
    if (!existsSync(this.path)) {
      return undefined;
    }
    return this.withLock(async (data) => ({ result: data[providerId] }));
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return toCredentialInfos(loadCredentialsFile(this.path));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    return this.withLock(async (data) => {
      const next = await fn(data[providerId]);
      if (next === undefined) {
        return { result: data[providerId] };
      }
      return { result: next, next: { ...data, [providerId]: next } };
    });
  }

  delete(providerId: string): Promise<void> {
    return this.withLock(async (data) => {
      if (!(providerId in data)) {
        return { result: undefined };
      }
      const { [providerId]: _deleted, ...rest } = data;
      return { result: undefined, next: rest };
    });
  }
}

/** In-memory CredentialStore seeded synchronously (for tests and overrides). */
class MemoryCredentialStore implements CredentialStore {
  private readonly credentials: Map<string, Credential>;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(data: CredentialData = {}) {
    this.credentials = new Map(Object.entries(data));
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(
      () => task(),
      () => task(),
    );
    this.chain = next.catch(() => {});
    return next;
  }

  async read(providerId: string): Promise<Credential | undefined> {
    return resolveCredentialKey(this.credentials.get(providerId));
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return toCredentialInfos(Object.fromEntries(this.credentials));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    return this.enqueue(async () => {
      const current = this.credentials.get(providerId);
      const next = await fn(current);
      if (next === undefined) {
        return current;
      }
      this.credentials.set(providerId, next);
      return next;
    });
  }

  delete(providerId: string): Promise<void> {
    return this.enqueue(async () => {
      this.credentials.delete(providerId);
    });
  }
}

/**
 * CredentialStore that pins one provider to a fixed credential (e.g. a
 * per-session OpenRouter BYOK key) while delegating every other provider to
 * the base store, so OAuth refreshes for other providers still persist there.
 */
class OverrideCredentialStore implements CredentialStore {
  constructor(
    private readonly base: CredentialStore,
    private readonly providerId: string,
    private credential: Credential,
  ) {}

  async read(providerId: string): Promise<Credential | undefined> {
    return providerId === this.providerId ? this.credential : this.base.read(providerId);
  }

  async list(): Promise<readonly CredentialInfo[]> {
    const infos = (await this.base.list()).filter((info) => info.providerId !== this.providerId);
    return [...infos, { providerId: this.providerId, type: this.credential.type }];
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    if (providerId !== this.providerId) {
      return this.base.modify(providerId, fn);
    }
    const next = await fn(this.credential);
    if (next !== undefined) {
      this.credential = next;
    }
    return this.credential;
  }

  async delete(providerId: string): Promise<void> {
    if (providerId !== this.providerId) {
      return this.base.delete(providerId);
    }
    throw new Error(`Cannot delete overridden '${this.providerId}' credential from a session-scoped auth store.`);
  }
}

/**
 * ModelsStore view of muaddib's pi.dev catalog, handed to every per-session
 * `ModelRuntime`.
 *
 * Session-scoped credential isolation (`withOpenRouterOverride`) means each
 * session gets its own `ModelRuntime`, i.e. its own model registry. Without
 * this bridge those registries would only ever see pi-ai's baked catalog while
 * the process-wide `piAiModels` registry sees the pi.dev overlay. Reading
 * straight from the shared in-memory catalog keeps one source of truth for
 * *which models exist* while leaving *whose key pays* per session.
 *
 * Reads return the provider's *complete* merged catalog (pi-ai built-ins plus
 * the overlay, every model type), not just the overlay: pi wraps most
 * providers with an overlay, but OpenRouter with a personalized catalog whose
 * stored list *replaces* the built-ins. A complete list is right for both.
 *
 * `lastModified` is reported as "newest possible" because
 * `modelCatalog.getModels()` has already applied the staleness gate against
 * pi-ai's baked catalog; applying it twice would drop valid overlays.
 *
 * The overlay is credential-independent: `modelCatalog` fetches pi.dev (which
 * needs no provider key) and pi's `Models.refresh()` no longer gates on a
 * resolvable credential, so every provider muaddib has fetched shows the same
 * model list here regardless of whether it can be authenticated.
 *
 * Writes are ignored rather than persisted or thrown: muaddib refreshes the
 * catalog itself, and pi's write paths (login/logout/setRuntimeApiKey, which
 * re-refresh with network enabled regardless of `allowModelNetwork`) must not
 * be able to take a room down. Reads are live, but pi snapshots them into each
 * provider closure at refresh time, so a runtime created before an on-miss
 * fetch keeps its snapshot until something refreshes it.
 */
class SharedCatalogModelsStore implements ModelsStore {
  async read(providerId: string): Promise<ModelsStoreEntry | undefined> {
    if (modelCatalog.getModels(providerId).length === 0) {
      return undefined;
    }
    return { models: piAiModels.getAllModels(providerId), lastModified: Number.MAX_SAFE_INTEGER };
  }

  async write(providerId: string): Promise<void> {
    console.warn(`Ignoring pi model-store write for '${providerId}': muaddib owns the pi.dev catalog.`);
  }

  async delete(): Promise<void> {}
}

/**
 * Muaddib's provider auth facade, replacing pi-coding-agent's removed
 * `AuthStorage` (pi 0.80.8). Owns the credential store and lazily builds the
 * `ModelRuntime` that `AgentSession` requires (offline: no models.json, no
 * catalog network refresh). `getApiKey` resolves plain stored api_key
 * credentials directly and defers to the ModelRuntime for everything else
 * (OAuth refresh, env-var fallback for known providers).
 */
export class AuthStore {
  private modelRuntimePromise?: Promise<ModelRuntime>;

  private constructor(
    readonly credentials: CredentialStore,
    readonly subscriptions: SubscriptionAuth,
    /** True for a BYOK view, whose `openrouter` key is the user's own. */
    readonly openRouterOverridden = false,
  ) {}

  static create(authPath: string, subscriptions: SubscriptionAuth): AuthStore {
    return new AuthStore(new FileCredentialStore(authPath), subscriptions);
  }

  static inMemory(data: CredentialData = {}, subscriptions = SubscriptionAuth.none()): AuthStore {
    return new AuthStore(new MemoryCredentialStore(data), subscriptions);
  }

  getModelRuntime(): Promise<ModelRuntime> {
    this.modelRuntimePromise ??= createOfflineModelRuntime(this.credentials);
    return this.modelRuntimePromise;
  }

  async getApiKey(provider: string): Promise<string | undefined> {
    const credential = await this.credentials.read(provider);
    if (credential?.type === "api_key" && credential.key) {
      return credential.key;
    }
    // This key is what the subscription falls back to, outside its arcs too.
    if (credential?.type === "oauth" && this.subscriptions.configures(provider)) {
      throw new Error(`auth.json holds an OAuth login for '${provider}', which has a subscription; it needs an API key.`);
    }
    const runtime = await this.getModelRuntime();
    const resolved = await runtime.getAuth(provider);
    return resolved?.auth.apiKey;
  }

  /** A session-scoped view of this store with the `openrouter` key replaced. */
  withOpenRouterOverride(key: string): AuthStore {
    return new AuthStore(
      new OverrideCredentialStore(this.credentials, "openrouter", { type: "api_key", key }),
      this.subscriptions,
      true,
    );
  }
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  return error.cause === undefined ? error.message : `${error.message}: ${describeError(error.cause)}`;
}

function createOfflineModelRuntime(credentials: CredentialStore): Promise<ModelRuntime> {
  return ModelRuntime.create({
    credentials,
    modelsPath: null,
    modelsStore: new SharedCatalogModelsStore(),
    allowModelNetwork: false,
  });
}

/** After a failed subscription request, the API key pays for this long before the subscription is retried. */
const SUBSCRIPTION_COOLDOWN_MS = 10 * 60_000;

/**
 * The one OAuth login a subscription uses from a shared auth.json. Every other
 * entry is invisible (pi's file may hold `!command` keys, which must not run
 * here), and so is a non-OAuth entry for the provider, so the subscription can
 * never resolve to someone's paid API key.
 */
class SubscriptionCredentialStore implements CredentialStore {
  constructor(
    private readonly file: FileCredentialStore,
    private readonly providerId: string,
  ) {}

  async read(providerId: string): Promise<Credential | undefined> {
    if (providerId !== this.providerId) {
      return undefined;
    }
    const credential = await this.file.readRawLocked(providerId);
    return credential?.type === "oauth" ? credential : undefined;
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return (await this.read(this.providerId)) ? [{ providerId: this.providerId, type: "oauth" }] : [];
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    if (providerId !== this.providerId) {
      throw new Error(`Subscription store for '${this.providerId}' cannot modify '${providerId}'.`);
    }
    const result = await this.file.modify(providerId, async (current) => current?.type === "oauth" ? fn(current) : undefined);
    return result?.type === "oauth" ? result : undefined;
  }

  async delete(): Promise<void> {
    throw new Error(`Subscription logins belong to the app that owns their auth.json; log out there.`);
  }
}

/**
 * Pays a provider's requests from a subscription OAuth login kept in another
 * app's auth.json — e.g. pi's "Sign in with ChatGPT" `openai` credential —
 * instead of muaddib's own API key, which stays the fallback (see
 * `streamSimpleWithSubscription`). The file stays shared with that app: token
 * refreshes take its lock, and only the configured provider's OAuth entry is
 * used. A failed subscription attempt puts the provider on its API key for
 * `SUBSCRIPTION_COOLDOWN_MS`.
 *
 * `arcs` limits a subscription to requests made for those arcs (the arc of the
 * enclosing cost span) — a personal plan should not pay for everyone's chat.
 */
export class SubscriptionAuth {
  private readonly runtimes = new Map<string, Promise<ModelRuntime>>();
  private readonly cooldownUntil = new Map<string, number>();

  private constructor(
    private readonly subscriptions: ReadonlyMap<string, { authFile: string; arcs?: ReadonlySet<string> }>,
    private readonly logger: Logger,
  ) {}

  static none(): SubscriptionAuth {
    return new SubscriptionAuth(new Map(), NOOP_LOGGER);
  }

  static fromConfig(config: SubscriptionsConfig | undefined, logger: Logger): SubscriptionAuth {
    if (config === undefined) {
      return SubscriptionAuth.none();
    }
    if (config === null || typeof config !== "object" || Array.isArray(config)) {
      throw new Error("subscriptions must be an object mapping provider ids to { authFile, arcs? }.");
    }
    const subscriptions = new Map<string, { authFile: string; arcs?: ReadonlySet<string> }>();
    for (const [provider, entry] of Object.entries(config)) {
      if (provider.startsWith("_comment")) {
        continue;
      }
      const { authFile, arcs, ...unknown } = (entry ?? {}) as { authFile?: unknown; arcs?: unknown };
      if (Object.keys(unknown).length > 0) {
        throw new Error(`subscriptions.${provider}: unknown field(s) ${Object.keys(unknown).join(", ")}.`);
      }
      if (typeof authFile !== "string" || !authFile.trim()) {
        throw new Error(`subscriptions.${provider}.authFile must be a non-empty path.`);
      }
      if (arcs !== undefined && (!Array.isArray(arcs) || !arcs.every((arc) => typeof arc === "string" && arc))) {
        throw new Error(`subscriptions.${provider}.arcs must be an array of arc names.`);
      }
      // The API key is the fallback, so the provider needs both kinds of login.
      const auth = piAiModels.getProvider(provider)?.auth;
      if (!auth?.oauth?.isSubscription || !auth.apiKey) {
        throw new Error(`subscriptions.${provider}: provider '${provider}' has no subscription login next to an API key.`);
      }
      subscriptions.set(provider, {
        authFile: resolveMuaddibPath(authFile, authFile),
        ...(arcs ? { arcs: new Set(arcs as string[]) } : {}),
      });
    }
    return new SubscriptionAuth(subscriptions, logger);
  }

  configures(provider: string): boolean {
    return this.subscriptions.has(provider);
  }

  /** Whether `provider` has a subscription that may pay for the current arc's requests. */
  covers(provider: string): boolean {
    const subscription = this.subscriptions.get(provider);
    if (!subscription) {
      return false;
    }
    if (!subscription.arcs) {
      return true;
    }
    const arc = currentCostSpan()?.attributes.arc;
    return arc !== undefined && subscription.arcs.has(arc);
  }

  /**
   * Request auth from the subscription for `provider` (its token refreshed when
   * due), or undefined when it does not cover the provider and arc, is cooling
   * down, or its login cannot be resolved — the latter starts a cooldown.
   * `signal` only cancels the wait: a refresh already under way still persists
   * its rotated token.
   */
  async getAuth(provider: string, signal?: AbortSignal): Promise<ModelAuth | undefined> {
    const authFile = this.subscriptions.get(provider)?.authFile;
    if (!authFile || !this.covers(provider) || (this.cooldownUntil.get(provider) ?? 0) > Date.now()) {
      return undefined;
    }
    try {
      let runtime = this.runtimes.get(provider);
      if (!runtime) {
        runtime = createOfflineModelRuntime(
          new SubscriptionCredentialStore(new FileCredentialStore(authFile), provider),
        );
        this.runtimes.set(provider, runtime);
      }
      const resolved = await (await runtime).getAuth(provider, { signal });
      // Without a stored login pi falls back to ambient credentials (env vars), which are not the subscription.
      if (resolved?.source !== "OAuth") {
        throw new Error(`${authFile} has no OAuth login for '${provider}'`);
      }
      // Header-only logins (e.g. Kimi) would need pi-ai's provider transport, which the replay bypasses.
      if (!resolved.auth.apiKey) {
        throw new Error(`the '${provider}' login yields no API token; only token-based subscriptions are supported`);
      }
      this.logger.debug(`Paying ${provider} with the subscription from ${authFile}`);
      return resolved.auth;
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      this.markFailed(provider, describeError(error));
      return undefined;
    }
  }

  markFailed(provider: string, reason: string): void {
    this.cooldownUntil.set(provider, Date.now() + SUBSCRIPTION_COOLDOWN_MS);
    this.logger.warn(
      `${provider} subscription failed; using the API key for ${SUBSCRIPTION_COOLDOWN_MS / 60_000} min: ${reason}`,
    );
  }
}
