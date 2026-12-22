import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

import { calculateCost, type Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { Dispatcher } from "undici";

import { recordUsage } from "../../cost/cost-span.js";
import { LLM_CALL_TYPE } from "../../cost/llm-call-type.js";
import { payableModelSpec } from "../../cost/model-remap.js";
import { emptyUsage } from "../../cost/usage.js";
import { parseModelSpec } from "../../models/model-spec.js";
import { piAiModels } from "../../models/pi-ai-models.js";
import { stringifyError, toConfiguredString } from "../../utils/index.js";
import { createGuardedDispatcher } from "../gondolin/network.js";
import { writeArtifactBytes } from "./artifact-storage.js";
import type { ToolContext, MuaddibTool } from "./types.js";
import { resolveLocalArtifactFilePath } from "./url-utils.js";
import { diagnosticFetch, RADIUS_API_BASE } from "./web.js";

export interface GenerateImageInput {
  prompt: string;
  image_urls?: string[];
}

export interface GeneratedImageResultItem {
  data: string;
  mimeType: string;
  artifactUrl: string;
}

export interface GenerateImageResult {
  summaryText: string;
  images: GeneratedImageResultItem[];
}

export type GenerateImageExecutor = (input: GenerateImageInput) => Promise<GenerateImageResult>;

const GENERATE_IMAGE_PARAMETERS = Type.Object({
  prompt: Type.String({
    description: "Text description of the image to generate.",
  }),
  image_urls: Type.Optional(
    Type.Array(Type.String({ format: "uri" }), {
      description: "Optional list of reference image URLs to include.",
    }),
  ),
});

const DEFAULT_IMAGE_LIMIT = 3_500_000;
const DEFAULT_IMAGE_GEN_TIMEOUT_MS = 120_000;
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const FINALIZE_IMAGE_TIMEOUT_MS = 30_000;
const FINALIZE_IMAGE_MAX_BUFFER = 64 * 1024 * 1024;
const FINALIZE_IMAGE_JPEG_QUALITY = "90";
const IMAGE_SUFFIX_BY_MIME_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

export function createGenerateImageTool(
  executors: { generateImage: GenerateImageExecutor },
  modelId?: string,
): MuaddibTool<typeof GENERATE_IMAGE_PARAMETERS> {
  const modelClause = modelId ? `using ${modelId}` : "using the configured image generation model";
  return {
    name: "generate_image",
    persistType: "summary",
    label: "Generate Image",
    description:
      `Generate image(s) ${modelClause}. Optionally include reference image URLs for edits or variations. This can easily take 5-10 minutes to complete, so bias towards telling the user you are generating an image before calling this tool, so they don't think you got stuck.`,
    parameters: GENERATE_IMAGE_PARAMETERS,
    execute: async (_toolCallId, params: GenerateImageInput) => {
      const output = await executors.generateImage(params);
      return {
        content: [
          { type: "text", text: output.summaryText },
          ...output.images.map((image) => ({
            type: "image" as const,
            data: image.data,
            mimeType: image.mimeType,
          })),
        ],
        details: {
          kind: "generate_image",
          count: output.images.length,
        },
      };
    },
  };
}

export function createDefaultGenerateImageExecutor(
  options: ToolContext,
): GenerateImageExecutor {

  const maxImageBytes = options.toolsConfig?.web?.maxImageBytes ?? DEFAULT_IMAGE_LIMIT;
  const dispatcher = createGuardedDispatcher(options.toolsConfig?.gondolin?.blockedCidrs);
  const timeoutMs = options.toolsConfig?.imageGen?.timeoutMs ?? DEFAULT_IMAGE_GEN_TIMEOUT_MS;

  return async (input: GenerateImageInput): Promise<GenerateImageResult> => {
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new Error("generate_image.prompt must be non-empty.");
    }

    const configuredModel = toConfiguredString(options.toolsConfig?.imageGen?.model);
    if (!configuredModel) {
      throw new Error("generate_image tool requires tools.imageGen.model configuration.");
    }

    const model = payableModelSpec(configuredModel, options.authStorage);
    const modelSpec = parseModelSpec(model);
    const { provider } = modelSpec;
    if (provider !== "radius" && provider !== "openrouter") {
      throw new Error(`tools.imageGen.model must use the radius or openrouter provider, got: ${provider}`);
    }

    const apiKey = toConfiguredString(await options.authStorage.getApiKey(provider));
    if (!apiKey) {
      throw new Error(`generate_image requires an API key for '${provider}' in auth.json.`);
    }

    const references: ReferenceImage[] = [];
    const imageUrls = input.image_urls ?? [];

    for (const rawImageUrl of imageUrls) {
      const imageUrl = rawImageUrl.trim();
      if (!imageUrl) {
        throw new Error("generate_image.image_urls entries must be non-empty URLs.");
      }

      references.push(await loadReferenceImage(options, imageUrl, maxImageBytes, dispatcher));
    }

    const request: ImageGenerationRequest = { apiKey, modelId: modelSpec.modelId, timeoutMs, prompt, references };
    const { images: generatedImages, usage } = provider === "radius"
      ? await generateViaRadius(request)
      : await generateViaOpenRouter(request);
    recordUsage(LLM_CALL_TYPE.GENERATE_IMAGE, model, usage);

    if (generatedImages.length === 0) {
      throw new Error("Image generation failed: No images generated by model.");
    }

    const images: GeneratedImageResultItem[] = [];
    for (const generatedImage of generatedImages) {
      const rawBytes = Buffer.from(generatedImage.b64Data, "base64");
      const rawMimeType = generatedImage.mediaType ?? sniffImageMimeType(rawBytes);
      if (!rawMimeType) {
        throw new Error("Image generation returned an image of undeterminable format (no media_type, unrecognized bytes).");
      }

      // Models typically return huge PNGs (textured styles easily exceed the
      // cap); share a watermarked JPEG instead.
      const finalized = await finalizeGeneratedImage(options, rawBytes);
      const imageBytes = finalized ?? rawBytes;
      const mimeType = finalized ? "image/jpeg" : rawMimeType;

      if (imageBytes.length > maxImageBytes) {
        throw new Error(
          `Generated image too large (${imageBytes.length} bytes). Maximum allowed: ${maxImageBytes} bytes`,
        );
      }

      const suffix = IMAGE_SUFFIX_BY_MIME_TYPE[mimeType] ?? ".png";
      const artifactUrl = await writeArtifactBytes(options, imageBytes, suffix);
      images.push({
        data: imageBytes.toString("base64"),
        mimeType,
        artifactUrl,
      });
    }

    const summaryText = images.map((entry) => `Generated image: ${entry.artifactUrl} (you must mention to the user explicitly)`).join("\n");

    return {
      summaryText,
      images,
    };
  };
}

interface ReferenceImage {
  /** Base64. */
  data: string;
  mimeType: string;
}

interface ImageGenerationRequest {
  apiKey: string;
  modelId: string;
  timeoutMs: number;
  prompt: string;
  references: ReferenceImage[];
}

interface ImageGenerationOutput {
  images: GeneratedImagePayload[];
  usage: Usage;
}

/**
 * OpenRouter's dedicated Images API. Image-only models (e.g. gpt-image-*)
 * are not served on /chat/completions at all; multimodal chat image models
 * (Gemini image, gpt-5.x-image) are served here too.
 */
async function generateViaOpenRouter(request: ImageGenerationRequest): Promise<ImageGenerationOutput> {
  const payload = await postImageRequest("OpenRouter", `${OPENROUTER_BASE_URL}/images`, request, {
    model: request.modelId,
    prompt: request.prompt,
    n: 1,
    ...(request.references.length > 0
      ? {
        input_references: request.references.map(({ data, mimeType }) => ({
          type: "image_url",
          image_url: { url: `data:${mimeType};base64,${data}` },
        })),
      }
      : {}),
  });
  return { images: extractGeneratedImages(payload), usage: extractUsageFromResponse(payload) };
}

interface RadiusImageResponse {
  output: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  usage?: Omit<Usage, "cost"> & { cost?: Usage["cost"] };
}

/** Radius' image API speaks pi's own content blocks and usage shape. */
async function generateViaRadius(request: ImageGenerationRequest): Promise<ImageGenerationOutput> {
  const payload = await postImageRequest("Radius", `${RADIUS_API_BASE}/image`, request, {
    model: request.modelId,
    context: {
      input: [
        { type: "text", text: request.prompt },
        ...request.references.map((reference) => ({ type: "image", ...reference })),
      ],
    },
  }) as RadiusImageResponse;
  const images = payload.output.flatMap((block) =>
    block.type === "image" ? [{ b64Data: block.data, mediaType: normalizeMimeType(block.mimeType) }] : []);
  const reportedCost = payload.usage?.cost;
  const hasCost = Number.isFinite(reportedCost?.total);
  const usage: Usage = { ...emptyUsage(), ...payload.usage, cost: { ...emptyUsage().cost, ...(hasCost ? reportedCost : {}) } };
  if (payload.usage && !hasCost) {
    const model = piAiModels.getModelsOfType("image", "radius").find(({ id }) => id === request.modelId);
    if (model) {
      calculateCost(model, usage);
    }
  }
  return { images, usage };
}

async function postImageRequest(
  service: string,
  url: string,
  request: ImageGenerationRequest,
  body: Record<string, unknown>,
): Promise<unknown> {
  const abortController = new AbortController();
  const timeoutId = setTimeout(() => {
    abortController.abort();
  }, request.timeoutMs);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${request.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: abortController.signal,
    });

    const bodyText = (await response.text()).trim();
    const parsedBody = parseJsonResponseBody(bodyText);

    if (!response.ok) {
      const details = toResponseErrorDetail(parsedBody, bodyText);
      throw new Error(`Image generation failed: ${service} HTTP ${response.status}: ${details}`);
    }

    const responseError = extractErrorMessage(parsedBody);
    if (responseError) {
      throw new Error(`Image generation failed: ${responseError}`);
    }

    return parsedBody;
  } catch (error) {
    if (isAbortError(error)) {
      throw new Error(`generate_image request timed out after ${request.timeoutMs}ms.`, { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

interface GeneratedImagePayload {
  b64Data: string;
  /** Absent when the provider could not determine the format. */
  mediaType?: string;
}

/**
 * Extract images from an OpenRouter Images API response:
 * `{ data: [{ b64_json, media_type }], usage }`.
 */
function extractGeneratedImages(payload: unknown): GeneratedImagePayload[] {
  if (!payload || typeof payload !== "object") {
    return [];
  }

  const entries = (payload as { data?: unknown }).data;
  if (!Array.isArray(entries)) {
    return [];
  }

  const images: GeneratedImagePayload[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const record = entry as { b64_json?: unknown; media_type?: unknown };
    if (typeof record.b64_json !== "string" || !record.b64_json.trim()) {
      continue;
    }

    const mediaType = typeof record.media_type === "string" && record.media_type.trim()
      ? normalizeMimeType(record.media_type)
      : undefined;
    images.push({ b64Data: record.b64_json.trim(), mediaType });
  }

  return images;
}

function normalizeMimeType(mimeType: string): string {
  const lower = mimeType.trim().toLowerCase();
  // Normalize non-standard "image/jpg" to the canonical "image/jpeg".
  return lower === "image/jpg" ? "image/jpeg" : lower;
}

/** Identify common raster formats from their magic bytes. */
function sniffImageMimeType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return "image/jpeg";
  }
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") {
    return "image/webp";
  }
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("latin1"))) {
    return "image/gif";
  }
  return undefined;
}

async function loadReferenceImage(
  options: ToolContext,
  imageUrl: string,
  maxImageBytes: number,
  dispatcher: Dispatcher,
): Promise<ReferenceImage> {
  // The artifacts host may resolve to an internal address, so our own artifacts are never fetched.
  const artifacts = options.toolsConfig?.artifacts;
  const artifactPath = resolveLocalArtifactFilePath(imageUrl, artifacts?.url, artifacts?.path);
  const { bytes, mimeType } = artifactPath
    ? await readArtifactImage(imageUrl, artifactPath)
    : await fetchImage(imageUrl, dispatcher);

  if (bytes.length > maxImageBytes) {
    throw new Error(
      `Failed to fetch reference image ${imageUrl}: Image too large (${bytes.length} bytes). Maximum allowed: ${maxImageBytes} bytes.`,
    );
  }

  return { data: bytes.toString("base64"), mimeType };
}

async function readArtifactImage(imageUrl: string, path: string): Promise<{ bytes: Buffer; mimeType: string }> {
  const bytes = await readFile(path);
  const mimeType = sniffImageMimeType(bytes);
  if (!mimeType) {
    throw new Error(`Failed to fetch reference image ${imageUrl}: artifact is not a PNG, JPEG, WebP or GIF image.`);
  }
  return { bytes, mimeType };
}

async function fetchImage(
  imageUrl: string,
  dispatcher: Dispatcher,
): Promise<{ bytes: Buffer; mimeType: string }> {
  const parsedUrl = new URL(imageUrl);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Failed to fetch reference image ${imageUrl}: URL must use http:// or https://.`);
  }

  const response = await diagnosticFetch(imageUrl, {
    headers: {
      "User-Agent": "muaddib/1.0",
    },
    dispatcher,
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch reference image ${imageUrl}: HTTP ${response.status}.`);
  }

  const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!contentType.startsWith("image/")) {
    throw new Error(
      `Failed to fetch reference image ${imageUrl}: URL is not an image (content-type: ${contentType || "unknown"}).`,
    );
  }

  return { bytes: Buffer.from(await response.arrayBuffer()), mimeType: contentType };
}

/**
 * Add the slop watermark and re-encode as JPEG in a single ImageMagick pass.
 * Returns undefined (keeping the raw image, unwatermarked) if conversion fails.
 */
async function finalizeGeneratedImage(options: ToolContext, imageBytes: Buffer): Promise<Buffer | undefined> {
  try {
    return await execFileWithStdin("convert", [
      "-",
      "-background",
      "white",
      "-alpha",
      "remove",
      "-gravity",
      "SouthEast",
      "-pointsize",
      "20",
      "-fill",
      "rgba(255,255,255,0.6)",
      "-stroke",
      "rgba(0,0,0,0.8)",
      "-strokewidth",
      "1",
      "-annotate",
      "+10+10",
      "🍌slop",
      "-quality",
      FINALIZE_IMAGE_JPEG_QUALITY,
      "jpg:-",
    ], imageBytes);
  } catch (error) {
    options.logger?.warn(`Failed to watermark/convert generated image to JPEG: ${stringifyError(error)}`);
    return undefined;
  }
}

function execFileWithStdin(file: string, args: string[], input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, {
      encoding: "buffer",
      timeout: FINALIZE_IMAGE_TIMEOUT_MS,
      maxBuffer: FINALIZE_IMAGE_MAX_BUFFER,
    }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      if (stdout.length === 0) {
        reject(new Error(`${file} produced no output`));
        return;
      }
      resolve(stdout);
    });
    // The process may exit (e.g. on bad input) before consuming stdin; the
    // exit error is reported through the callback above.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

function parseJsonResponseBody(body: string): unknown {
  if (!body) {
    return {};
  }

  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new Error(`Expected JSON response body, got: ${body.slice(0, 200)}`);
  }
}

function toResponseErrorDetail(parsedBody: unknown, rawBody: string): string {
  const fromParsed = extractErrorMessage(parsedBody);
  if (fromParsed) {
    return fromParsed;
  }

  if (rawBody) {
    return rawBody;
  }

  return "(empty response body)";
}

function extractErrorMessage(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const asRecord = value as Record<string, unknown>;
  const directError = asRecord.error;

  if (typeof directError === "string") {
    return directError;
  }

  if (directError && typeof directError === "object") {
    const message = (directError as Record<string, unknown>).message;
    if (typeof message === "string" && message.trim()) {
      return message.trim();
    }
  }

  return undefined;
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError");
}

function extractUsageFromResponse(payload: unknown): Usage {
  const usage = emptyUsage();
  if (!payload || typeof payload !== "object") return usage;

  const raw = (payload as Record<string, unknown>).usage;
  if (!raw || typeof raw !== "object") return usage;

  const u = raw as Record<string, unknown>;
  if (typeof u.prompt_tokens === "number") usage.input = u.prompt_tokens;
  if (typeof u.completion_tokens === "number") usage.output = u.completion_tokens;
  if (typeof u.total_tokens === "number") usage.totalTokens = u.total_tokens;

  // OpenRouter reports USD cost via usage.cost (legacy: native_tokens_cost / total_cost).
  const nativeCost = u.native_tokens_cost;
  const totalCost = u.total_cost;
  const cost = u.cost;
  if (typeof cost === "number" && cost > 0) {
    usage.cost.total = cost;
  } else if (typeof nativeCost === "number" && nativeCost > 0) {
    usage.cost.total = nativeCost;
  } else if (typeof totalCost === "number" && totalCost > 0) {
    usage.cost.total = totalCost;
  }

  return usage;
}
