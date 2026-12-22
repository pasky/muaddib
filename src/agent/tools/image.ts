import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

import type { ImageApi, ImageContent, ImageModel } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { Dispatcher } from "undici";

import { recordUsage } from "../../cost/cost-span.js";
import { LLM_CALL_TYPE } from "../../cost/llm-call-type.js";
import { payableModelSpec } from "../../cost/model-remap.js";
import { parseModelSpec } from "../../models/model-spec.js";
import { piAiModels, refreshProviderCatalog } from "../../models/pi-ai-models.js";
import { stringifyError, toConfiguredString } from "../../utils/index.js";
import { createGuardedDispatcher } from "../gondolin/network.js";
import { writeArtifactBytes } from "./artifact-storage.js";
import type { ToolContext, MuaddibTool } from "./types.js";
import { resolveLocalArtifactFilePath } from "./url-utils.js";
import { diagnosticFetch } from "./web.js";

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
/** Provider errors can carry whole response bodies. */
const ERROR_MESSAGE_LIMIT = 2_000;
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

    const modelSpec = payableModelSpec(configuredModel, options.authStorage);
    const model = await resolveImageModel(modelSpec);
    const apiKey = toConfiguredString(await options.authStorage.getApiKey(model.provider));
    if (!apiKey) {
      throw new Error(`generate_image requires an API key for '${model.provider}' in auth.json.`);
    }

    const references: ImageContent[] = [];
    const imageUrls = input.image_urls ?? [];

    for (const rawImageUrl of imageUrls) {
      const imageUrl = rawImageUrl.trim();
      if (!imageUrl) {
        throw new Error("generate_image.image_urls entries must be non-empty URLs.");
      }

      references.push(await loadReferenceImage(options, imageUrl, maxImageBytes, dispatcher));
    }

    const result = await piAiModels.generateImages(
      model,
      { input: [{ type: "text", text: prompt }, ...references] },
      // Images are billed per request: never retry one automatically.
      { apiKey, timeoutMs, maxRetries: 0 },
    );
    if (result.usage) {
      recordUsage(LLM_CALL_TYPE.GENERATE_IMAGE, modelSpec, result.usage);
    }
    if (result.stopReason !== "stop") {
      throw new Error(`Image generation failed: ${(result.errorMessage ?? result.stopReason).slice(0, ERROR_MESSAGE_LIMIT)}`);
    }

    const generatedImages = result.output.filter((block) => block.type === "image");
    if (generatedImages.length === 0) {
      throw new Error("Image generation failed: No images generated by model.");
    }

    const images: GeneratedImageResultItem[] = [];
    for (const generatedImage of generatedImages) {
      const rawBytes = Buffer.from(generatedImage.data, "base64");

      // Models typically return huge PNGs (textured styles easily exceed the
      // cap); share a watermarked JPEG instead.
      const finalized = await finalizeGeneratedImage(options, rawBytes);
      const imageBytes = finalized ?? rawBytes;
      const mimeType = finalized ? "image/jpeg" : generatedImage.mimeType;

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

async function resolveImageModel(modelSpec: string): Promise<ImageModel<ImageApi>> {
  const { provider, modelId } = parseModelSpec(modelSpec);
  let model = piAiModels.getModelOfType("image", provider, modelId);
  if (!model) {
    // Possibly released after this process started, as in PiAiModelAdapter.resolve().
    await refreshProviderCatalog(provider);
    model = piAiModels.getModelOfType("image", provider, modelId);
  }
  if (!model) {
    throw new Error(`tools.imageGen.model '${modelSpec}' is not a known image model.`);
  }
  return model;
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
): Promise<ImageContent> {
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

  return { type: "image", data: bytes.toString("base64"), mimeType };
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
