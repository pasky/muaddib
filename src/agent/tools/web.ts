import { readFile } from "node:fs/promises";
import { extname } from "node:path";

import { Type } from "typebox";
import { fetch as undiciFetch, type Dispatcher, type RequestInit as UndiciRequestInit } from "undici";

import type { ToolContext, MuaddibTool } from "./types.js";
import { resolveLocalArtifactFilePath } from "./url-utils.js";
import { BlockedAddressError, createGuardedDispatcher } from "../gondolin/network.js";
import { NetworkBoundaryService } from "../network-boundary-service.js";
import { getRedirectTarget, recordNetworkTrustEvent } from "../network-boundary.js";
import { responseText } from "../message.js";
import { LLM_CALL_TYPE } from "../../cost/llm-call-type.js";
import { toConfiguredString } from "../../utils/index.js";

export interface VisitWebpageImageResult {
  kind: "image";
  data: string;
  mimeType: string;
}

export type VisitWebpageResult = string | VisitWebpageImageResult;

export type WebSearchExecutor = (query: string, objective?: string) => Promise<string>;
export type VisitWebpageExecutor = (url: string, query?: string) => Promise<VisitWebpageResult>;

const DEFAULT_WEB_CONTENT_LIMIT = 40_000;
const DEFAULT_IMAGE_LIMIT = 3_500_000;
/** For error bodies (can be whole HTML pages) and Radius notes; only the start is useful to the model. */
const ERROR_BODY_LIMIT = 2_000;

export const RADIUS_API_BASE = "https://radius.pi.dev/v1";

/** Radius web API retry config (on 429/502/503). Mutable for test override. */
export const radiusRetryConfig = { delaysMs: [0, 10_000, 30_000] };

const networkBoundary = new NetworkBoundaryService();

/**
 * Wrap a fetch call to surface the `.cause` from Node's opaque "fetch failed" TypeError.
 * Node 18+ fetch throws `TypeError("fetch failed")` for network-level errors
 * (DNS, connection refused, TLS, etc.) with the real reason buried in `.cause`.
 * A BlockedAddressError is rethrown as is.
 */
export async function diagnosticFetch(
  input: string,
  init?: RequestInit & { dispatcher?: Dispatcher },
): Promise<Response> {
  try {
    // Node's own fetch may reject our dispatcher, see createGuardedDispatcher.
    return init?.dispatcher
      ? await undiciFetch(input, init as UndiciRequestInit) as unknown as Response
      : await fetch(input, init);
  } catch (err: unknown) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof BlockedAddressError) throw cause;
    const causeMsg = cause instanceof Error ? cause.message : cause ? String(cause) : "";
    const baseMsg = err instanceof Error ? err.message : String(err);
    const detail = causeMsg && !baseMsg.includes(causeMsg) ? `${baseMsg}: ${causeMsg}` : baseMsg;
    throw new Error(`${init?.method ?? "GET"} ${input} failed: ${detail}`, { cause: err });
  }
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const WEB_SEARCH_PARAMETERS = Type.Object({
  query: Type.String({
    description: "Short, focused keyword query.",
  }),
  objective: Type.Optional(Type.String({
    description: "Recommended: one sentence on what information you need and any context (timeframe, preferred sources). " +
      "Complements the keywords, do not just repeat them.",
  })),
});

const VISIT_WEBPAGE_PARAMETERS = Type.Object({
  url: Type.String({
    format: "uri",
    description: "The URL to visit.",
  }),
  query: Type.Optional(Type.String({
    description: "Optional: describe what information to extract from the page. " +
      "When provided, the content transcript will focus on this query.",
  })),
});

export function createWebSearchTool(executors: { webSearch: WebSearchExecutor }): MuaddibTool<typeof WEB_SEARCH_PARAMETERS> {
  return {
    name: "web_search",
    persistType: "summary",
    label: "Web Search",
    description: "Search the web and return top results with titles, URLs, and descriptions.",
    parameters: WEB_SEARCH_PARAMETERS,
    execute: async (_toolCallId, params) => {
      const output = await executors.webSearch(params.query, params.objective);
      return {
        content: [{ type: "text", text: output }],
        details: {
          query: params.query,
          objective: params.objective,
        },
      };
    },
  };
}

export function createVisitWebpageTool(
  executors: { visitWebpage: VisitWebpageExecutor },
): MuaddibTool<typeof VISIT_WEBPAGE_PARAMETERS> {
  return {
    name: "visit_webpage",
    persistType: "summary",
    label: "Visit Webpage",
    description:
      "Visit the given URL and return content as markdown text, or as image content for image URLs.",
    parameters: VISIT_WEBPAGE_PARAMETERS,
    execute: async (_toolCallId, params) => {
      const output = await executors.visitWebpage(params.url, params.query);
      return toolResultFromVisitWebpageOutput(params.url, output);
    },
  };
}

/**
 * Simple rate limiter that ensures a minimum interval between calls.
 */
class RateLimiter {
  private lastCallTime = 0;
  private readonly minIntervalMs: number;

  constructor(maxCallsPerSecond = 1.0) {
    this.minIntervalMs = maxCallsPerSecond > 0 ? 1000 / maxCallsPerSecond : 0;
  }

  async waitIfNeeded(): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    const now = Date.now();
    const elapsed = now - this.lastCallTime;
    if (elapsed < this.minIntervalMs) {
      await new Promise((r) => setTimeout(r, this.minIntervalMs - elapsed));
    }
    this.lastCallTime = Date.now();
  }

  reset(): void {
    this.lastCallTime = 0;
  }
}

// Shared rate limiters for web tools (per-process singletons).
const searchRateLimiter = new RateLimiter(1.0);
const visitRateLimiter = new RateLimiter(1.0);

/** Reset rate limiter state (for tests). */
export function resetWebRateLimiters(): void {
  searchRateLimiter.reset();
  visitRateLimiter.reset();
}

const MAX_VISIT_REDIRECTS = 10;

function truncateContent(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}\n\n..._Content truncated_...` : text;
}

function isHttpUrl(url: URL | null): url is URL {
  return url?.protocol === "http:" || url?.protocol === "https:";
}

function hasNonUserAgentHeaders(headers: Record<string, string>): boolean {
  return Object.entries(headers).some(
    ([key, value]) => key.toLowerCase() !== "user-agent" && String(value).trim().length > 0,
  );
}

async function ensureVisitUrlTrusted(options: ToolContext, url: string): Promise<void> {
  // Auto-trust URLs the harness provided auth headers for (e.g. Slack file URLs).
  const hasHarnessAuth = Object.keys(resolveHttpHeaderPrefixes(options.secrets)).some((p) => url.startsWith(p));
  if (hasHarnessAuth) {
    await recordNetworkTrustEvent(options.arc, { source: "approval", rawUrl: url });
    return;
  }

  await networkBoundary.ensureUrlTrustedForVisit(
    {
      arc: options.arc,
      serverTag: options.serverTag,
      channelName: options.channelName,
      gondolinConfig: options.toolsConfig?.gondolin ?? {},
    },
    url,
  );
}

interface VisitResponseWithRedirectsResult {
  response: Response;
  sawAuthHeaders: boolean;
}

async function fetchVisitResponseWithRedirects(
  options: ToolContext,
  startUrl: string,
  init: Omit<RequestInit, "headers" | "redirect"> & {
    headers?: Record<string, string>;
    dispatcher: Dispatcher;
  },
): Promise<VisitResponseWithRedirectsResult> {
  let currentUrl = startUrl;
  let sawAuthHeaders = false;

  for (let redirectCount = 0; redirectCount <= MAX_VISIT_REDIRECTS; redirectCount += 1) {
    const requestHeaders = buildVisitHeaders(options, currentUrl, init.headers);
    sawAuthHeaders ||= hasNonUserAgentHeaders(requestHeaders);

    const response = await diagnosticFetch(currentUrl, {
      ...init,
      headers: requestHeaders,
      redirect: "manual",
    });

    const redirectTarget = getRedirectTarget(response, currentUrl);
    if (!redirectTarget) {
      return { response, sawAuthHeaders };
    }

    if (response.body) {
      try {
        await response.body.cancel();
      } catch {
        // ignore cancellation failures on redirect hops
      }
    }
    await networkBoundary.recordRedirect(
      { arc: options.arc },
      {
        fromUrl: currentUrl,
        rawUrl: redirectTarget,
      },
    );
    currentUrl = redirectTarget;
  }

  throw new Error(`visit_webpage failed: too many redirects for ${startUrl}`);
}

export function createDefaultWebSearchExecutor(
  options: ToolContext,
): WebSearchExecutor {
  const maxWebContentLength = options.toolsConfig?.web?.maxWebContentLength ?? DEFAULT_WEB_CONTENT_LIMIT;

  return async (query: string, objective?: string): Promise<string> => {
    const trimmedQuery = query.trim();
    const trimmedObjective = objective?.trim();
    if (!trimmedQuery) {
      throw new Error("web_search.query must be non-empty.");
    }

    await searchRateLimiter.waitIfNeeded();

    const response = await radiusPost<RadiusSearchResponse>(options, "web_search", "/search", {
      query: trimmedQuery,
      ...(trimmedObjective ? { objective: trimmedObjective } : {}),
    });
    if (response.results.length === 0) {
      return "No search results found. Try a different query.";
    }

    // Format first: a malformed response throws here, before it can seed trust.
    const formatted = response.results.map((result) => {
      const published = result.publishDate ? `\nPublished: ${result.publishDate}` : "";
      return `### ${result.title}\nURL: ${result.url}${published}\n${result.text.trim()}`;
    });

    await networkBoundary.recordSearchResultUrls(
      { arc: options.arc },
      response.results.map((result) => URL.parse(result.url)).filter(isHttpUrl).map((url) => url.href),
    );

    return `## Search Results\n\n${truncateContent(formatted.join("\n\n"), maxWebContentLength)}`;
  };
}

export function createDefaultVisitWebpageExecutor(
  options: ToolContext,
): VisitWebpageExecutor {

  const maxWebContentLength = options.toolsConfig?.web?.maxWebContentLength ?? DEFAULT_WEB_CONTENT_LIMIT;
  const maxImageBytes = options.toolsConfig?.web?.maxImageBytes ?? DEFAULT_IMAGE_LIMIT;
  const dispatcher = createGuardedDispatcher(options.toolsConfig?.gondolin?.blockedCidrs);

  return async (url: string, query?: string): Promise<VisitWebpageResult> => {
    const parsedUrl = new URL(url);
    if (!isHttpUrl(parsedUrl)) {
      throw new Error("Invalid URL. Must start with http:// or https://");
    }
    // Refuse before the URL reaches the trust ledger, logs or any request.
    if (parsedUrl.username || parsedUrl.password) {
      throw new Error("visit_webpage failed: URLs with embedded credentials are not supported.");
    }

    // Check if this is a local artifact we can read directly from disk.
    const localResult = await tryReadLocalArtifact(options, url, maxWebContentLength, maxImageBytes);
    if (localResult !== null) {
      return localResult;
    }

    await ensureVisitUrlTrusted(options, url);
    await visitRateLimiter.waitIfNeeded();
    await networkBoundary.recordVisit({ arc: options.arc }, url);

    const baseRequestHeaders = {
      "User-Agent": "muaddib/1.0",
    };
    const initialRequestHeaders = buildVisitHeaders(options, url, baseRequestHeaders);
    let hasAuthHeaders = hasNonUserAgentHeaders(initialRequestHeaders);

    let contentType = "";
    try {
      const { response: headResponse, sawAuthHeaders } = await fetchVisitResponseWithRedirects(options, url, {
        dispatcher,
        method: "HEAD",
        headers: baseRequestHeaders,
      });
      hasAuthHeaders ||= sawAuthHeaders;
      options.logger?.debug(`HEAD ${url} → ${headResponse.status} content-type=${headResponse.headers.get("content-type") ?? "(none)"}`);
      if (headResponse.ok) {
        contentType = (headResponse.headers.get("content-type") ?? "").toLowerCase();
      }
      if (headResponse.body) {
        try {
          await headResponse.body.cancel();
        } catch {
          // ignore cancellation failures for HEAD probes
        }
      }
    } catch (err) {
      if (err instanceof BlockedAddressError) throw err;
      // Recovery strategy: some sites disallow HEAD; continue with reader fallback.
      options.logger?.debug(`HEAD ${url} failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (contentType.startsWith("image/") && !contentType.includes("svg")) {
      const { response: imageResponse } = await fetchVisitResponseWithRedirects(options, url, {
        dispatcher,
        headers: baseRequestHeaders,
      });
      if (!imageResponse.ok) {
        throw new Error(`Failed to download image: HTTP ${imageResponse.status}`);
      }

      const rawImageMime =
        (imageResponse.headers.get("content-type") ?? "image/png").split(";")[0].trim();
      // Normalize non-standard "image/jpg" to the canonical "image/jpeg".
      const imageMimeType = rawImageMime === "image/jpg" ? "image/jpeg" : rawImageMime;
      const imageBytes = Buffer.from(await imageResponse.arrayBuffer());
      if (imageBytes.length > maxImageBytes) {
        throw new Error(
          `Image too large (${imageBytes.length} bytes). Maximum allowed: ${maxImageBytes} bytes`,
        );
      }

      return {
        kind: "image",
        data: imageBytes.toString("base64"),
        mimeType: imageMimeType,
      };
    }

    if (hasAuthHeaders) {
      const { response } = await fetchVisitResponseWithRedirects(options, url, {
        dispatcher,
        headers: baseRequestHeaders,
      });

      if (!response.ok) {
        const errorBody = (await response.text()).trim();
        throw new Error(`visit_webpage failed: HTTP ${response.status}: ${errorBody.slice(0, ERROR_BODY_LIMIT)}`);
      }

      const rawContentType = (response.headers.get("content-type") ?? "").toLowerCase();
      const isTextLike =
        rawContentType.startsWith("text/") ||
        rawContentType.includes("json") ||
        rawContentType.includes("xml") ||
        rawContentType.includes("javascript");

      if (!isTextLike && rawContentType && !rawContentType.startsWith("image/")) {
        // Binary content — return as base64.
        const data = Buffer.from(await response.arrayBuffer());
        const truncated = data.length > maxWebContentLength;
        const slice = truncated ? data.subarray(0, maxWebContentLength) : data;
        const b64 = slice.toString("base64");
        const suffix = truncated ? " (truncated)" : "";
        return `## Binary content from ${url} (content-type: ${rawContentType})\n\nBase64${suffix}: ${b64}`;
      }

      const body = (await response.text()).trim();

      if (!body) {
        return `## Content from ${url}\n\n(Empty response)`;
      }

      return transcribeWebContent(body, url, query, options, maxWebContentLength);
    }

    // Provenance notes stay outside the LLM transcription so it cannot drop them.
    const { body, notes } = await fetchViaRadius(options, url, query);
    const prefix = notes.map((note) => `${truncateContent(note, ERROR_BODY_LIMIT)}\n\n`).join("");

    if (!body) {
      return `${prefix}## Content from ${url}\n\n(Empty response)`;
    }

    return prefix + await transcribeWebContent(body, url, query, options, maxWebContentLength);
  };
}

/**
 * Try to read a URL as a local artifact from disk. Returns null if the URL
 * does not match the configured artifacts URL.
 */
async function tryReadLocalArtifact(
  options: ToolContext,
  url: string,
  maxContentLength: number,
  maxImageBytes: number,
): Promise<VisitWebpageResult | null> {
  const artifactsPath = options.toolsConfig?.artifacts?.path;
  const artifactsUrl = options.toolsConfig?.artifacts?.url;
  const filePath = resolveLocalArtifactFilePath(url, artifactsUrl, artifactsPath);
  if (!filePath) return null;

  const ext = extname(filePath).toLowerCase();
  const imageMime = IMAGE_EXTENSIONS[ext];

  if (imageMime) {
    const data = await readFile(filePath);
    if (data.length > maxImageBytes) {
      throw new Error(`Image too large: ${data.length} bytes`);
    }
    return { kind: "image", data: data.toString("base64"), mimeType: imageMime };
  }

  // Text file.
  const data = await readFile(filePath, "utf-8");
  return truncateContent(data, maxContentLength);
}

interface RadiusSearchResponse {
  results: Array<{ url: string; title: string; text: string; publishDate?: string }>;
}

interface RadiusWebFetchResponse {
  results: Array<{ url: string; finalUrl?: string; text: string; fullContent?: string; warnings?: string[] }>;
  errors: Array<{ url: string; status?: number; message: string }>;
}

/**
 * Fetch one public page as markdown through Radius web_fetch (Parallel extract).
 * A query becomes the extraction objective, focusing the excerpts.
 */
async function fetchViaRadius(
  options: ToolContext,
  url: string,
  query: string | undefined,
): Promise<{ body: string; notes: string[] }> {
  // Fragments never reach the site itself and may carry tokens, so keep them from Radius too.
  const publicUrl = new URL(url);
  publicUrl.hash = "";

  const response = await radiusPost<RadiusWebFetchResponse>(options, "visit_webpage", "/web_fetch", {
    urls: [publicUrl.href],
    output: "full",
    ...(query ? { objective: query } : {}),
  });

  const result = response.results[0];
  if (!result) {
    const error = response.errors[0];
    const status = error?.status ? `HTTP ${error.status}: ` : "";
    throw new Error(`visit_webpage failed: could not read ${url}: ${status}${(error?.message ?? "no content returned").slice(0, ERROR_BODY_LIMIT)}`);
  }

  const notes = (result.warnings ?? []).map((warning) => `_Warning: ${warning}_`);
  if (result.finalUrl && URL.parse(result.finalUrl)?.href !== publicUrl.href) {
    notes.push(`_Content was read from ${result.finalUrl}_`);
  }
  return { body: result.fullContent?.trim() || result.text.trim(), notes };
}

/**
 * POST to the Radius web API (search/fetch billed to the org's credit),
 * retrying on rate limiting and upstream unavailability.
 */
async function radiusPost<T>(
  options: ToolContext,
  toolName: string,
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const apiKey = await options.authStorage.getApiKey("radius");
  if (!apiKey) {
    throw new Error(`${toolName} requires a Radius API key (auth.json key 'radius').`);
  }

  const { delaysMs } = radiusRetryConfig;
  for (let attempt = 0; ; attempt++) {
    const delay = delaysMs[attempt];
    if (delay > 0) {
      options.logger?.info(`Waiting ${delay / 1000}s before Radius retry ${attempt + 1}/${delaysMs.length}`);
      await new Promise((r) => setTimeout(r, delay));
    }

    const response = await diagnosticFetch(`${RADIUS_API_BASE}${path}`, {
      method: "POST",
      headers: {
        "User-Agent": "muaddib/1.0",
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    });

    const retryable = response.status === 429 || response.status === 502 || response.status === 503;
    if (retryable && attempt < delaysMs.length - 1) {
      try {
        await response.body?.cancel();
      } catch {
        // ignore cancellation failures before a retry
      }
      continue;
    }

    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${toolName} failed: Radius HTTP ${response.status}: ${text.trim().slice(0, ERROR_BODY_LIMIT)}`);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`${toolName} failed: Radius returned invalid JSON: ${text.slice(0, 200)}`);
    }
  }
}

const WEB_TRANSCRIPT_SYSTEM_PROMPT =
  "You are a web content transcriber. Produce a clean, parsimonious transcript of the webpage content below.\n" +
  "Rules:\n" +
  "- Preserve all substantive content verbatim — exact wording, tone, and nuance\n" +
  "- Preserve all meaningful URLs/links inline in markdown format\n" +
  "- Remove: navigation menus, cookie banners/consent dialogs, login/signup forms, " +
  "site-wide footer links, sidebar widgets, ads, breadcrumbs, \"related products\", " +
  "shopping carts, social sharing buttons, and other non-content boilerplate\n" +
  "- Keep document structure (headings, lists, tables) intact\n" +
  "- Do NOT summarize or paraphrase — transcribe the actual content literally\n" +
  "- Do NOT add commentary or explanations\n" +
  "- Be thorough with the actual content but ruthless with boilerplate\n" +
  "- CRITICAL: If the page is an error, CAPTCHA, access-denied, or bot-detection wall, " +
  "output ONLY the literal error text you see. NEVER fabricate, guess, or reconstruct " +
  "what the article would say from your training data. You do not know the page content.";

/**
 * Post-process fetched web content through an LLM to strip boilerplate,
 * falling back to basic formatting when no model is configured.
 */
async function transcribeWebContent(
  body: string,
  url: string,
  query: string | undefined,
  options: ToolContext,
  maxLength: number,
): Promise<string> {
  const modelSpec = toConfiguredString(options.toolsConfig?.visitWebpage?.model);
  if (!modelSpec) {
    return formatTextContent(url, body, maxLength);
  }

  // Pre-clean and truncate before sending to LLM.
  const cleaned = truncateContent(body.replace(/\n{3,}/g, "\n\n"), maxLength);

  const systemPrompt = query
    ? `${WEB_TRANSCRIPT_SYSTEM_PROMPT}\n\nFocus especially on information relevant to: ${query}`
    : WEB_TRANSCRIPT_SYSTEM_PROMPT;

  try {
    const response = await options.modelAdapter.completeSimple(
      modelSpec,
      {
        messages: [
          {
            role: "user",
            content: cleaned,
            timestamp: Date.now(),
          },
        ],
        systemPrompt,
      },
      {
        callType: LLM_CALL_TYPE.VISIT_WEBPAGE,
        logger: options.logger,
        streamOptions: { reasoning: "low" },
      },
    );

    const text = responseText(response);
    if (text) {
      return `## Content from ${url}\n\n${text}`;
    }
  } catch (error) {
    options.logger?.error?.(
      "Web content transcription failed, returning raw content",
      error,
    );
  }

  return formatTextContent(url, body, maxLength);
}

/**
 * Format text content: collapse excessive newlines, truncate, and wrap.
 */
function formatTextContent(url: string, body: string, maxLength: number): string {
  // Clean up multiple line breaks (3+ newlines → 2).
  const cleaned = truncateContent(body.replace(/\n{3,}/g, "\n\n"), maxLength);

  return `## Content from ${url}\n\n${cleaned}`;
}

function toolResultFromVisitWebpageOutput(url: string, output: VisitWebpageResult) {
  if (typeof output === "string") {
    return {
      content: [{ type: "text" as const, text: output }],
      details: { url, kind: "text" as const },
    };
  }

  return {
    content: [
      {
        type: "image" as const,
        data: output.data,
        mimeType: output.mimeType,
      },
    ],
    details: { url, kind: output.kind, mimeType: output.mimeType },
  };
}


function buildVisitHeaders(
  options: ToolContext,
  url: string,
  extras: Record<string, string> = {},
): Record<string, string> {
  const headers = {
    ...extras,
  };

  // Exact URL match from secrets.http_headers. The fragment is not part of the request.
  const exactHeaders = resolveHttpHeadersExact(options.secrets, url.replace(/#.*$/su, ""));
  if (exactHeaders) {
    Object.assign(headers, exactHeaders);
    return headers;
  }

  // Prefix match from secrets.http_header_prefixes.
  const prefixHeaders = resolveHttpHeaderPrefixes(options.secrets);
  for (const [prefix, values] of Object.entries(prefixHeaders)) {
    if (!url.startsWith(prefix)) {
      continue;
    }

    Object.assign(headers, values);
    break;
  }

  return headers;
}

function resolveHttpHeadersExact(
  secrets: Record<string, unknown> | undefined,
  url: string,
): Record<string, string> | null {
  const raw = asObjectRecord(secrets?.http_headers);
  if (!raw) return null;

  const candidate = asObjectRecord(raw[url]);
  if (!candidate) return null;

  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(candidate)) {
    if (typeof value === "string" && value.trim()) {
      normalized[name] = value;
    }
  }

  return Object.keys(normalized).length > 0 ? normalized : null;
}

function resolveHttpHeaderPrefixes(
  secrets: Record<string, unknown> | undefined,
): Record<string, Record<string, string>> {
  const raw = asObjectRecord(secrets?.http_header_prefixes);
  if (!raw) {
    return {};
  }

  const resolved: Record<string, Record<string, string>> = {};
  for (const [prefix, headerObject] of Object.entries(raw)) {
    const headers = asObjectRecord(headerObject);
    if (!headers || !prefix) {
      continue;
    }

    const normalized: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      if (typeof value === "string" && value.trim()) {
        normalized[name] = value;
      }
    }

    if (Object.keys(normalized).length > 0) {
      resolved[prefix] = normalized;
    }
  }

  return resolved;
}

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}
