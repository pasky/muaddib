import { parseModelSpec } from "../models/model-spec.js";
import { piAiModels } from "../models/pi-ai-models.js";
import { normalizeOpenRouterModelId } from "../models/provider-overrides.js";

/** Move only operator-billed Radius models to the BYOK user's OpenRouter key. */
export function remapRadiusToOpenRouter(modelSpec: string): string {
  return parseModelSpec(modelSpec).provider === "radius" ? remapToOpenRouter(modelSpec) : modelSpec;
}

export function remapToOpenRouter(modelSpec: string): string {
  const parsed = parseModelSpec(modelSpec);
  if (parsed.provider === "openrouter") {
    return parsed.raw;
  }
  if (parsed.provider === "radius") {
    // Radius ids are bare ("gemini-4-neon"); find the lab prefix in OpenRouter's catalog.
    const names = [parsed.modelId, normalizeOpenRouterModelId(parsed.modelId)];
    const match = piAiModels.getModels("openrouter").find((model) => names.includes(model.id.slice(model.id.indexOf("/") + 1)));
    if (!match) {
      throw new Error(`No OpenRouter equivalent for '${modelSpec}'.`);
    }
    return `openrouter:${match.id}`;
  }
  return `openrouter:${parsed.provider}/${parsed.modelId}`;
}
