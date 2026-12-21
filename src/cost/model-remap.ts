import type { AuthStore } from "../auth/auth-store.js";
import { parseModelSpec } from "../models/model-spec.js";
import { piAiModels } from "../models/pi-ai-models.js";
import { normalizeOpenRouterModelId } from "../models/provider-overrides.js";

/**
 * The spec to actually run under `authStorage`. A BYOK store replaces only the
 * OpenRouter key, so a `radius:` model would bill the operator: run its
 * OpenRouter equivalent on the user's key instead.
 */
export function payableModelSpec(modelSpec: string, authStorage: Pick<AuthStore, "openRouterOverridden">): string {
  return authStorage.openRouterOverridden && parseModelSpec(modelSpec).provider === "radius"
    ? remapToOpenRouter(modelSpec)
    : modelSpec;
}

export function remapToOpenRouter(modelSpec: string): string {
  const parsed = parseModelSpec(modelSpec);
  if (parsed.provider === "openrouter") {
    return parsed.raw;
  }
  if (parsed.provider === "radius") {
    // Radius ids are bare ("gemini-4-neon"); find the lab prefix in OpenRouter's catalog.
    const names = [parsed.modelId, normalizeOpenRouterModelId(parsed.modelId)];
    const match = [...piAiModels.getModels("openrouter"), ...piAiModels.getModelsOfType("image", "openrouter")]
      .find((model) => names.includes(model.id.slice(model.id.indexOf("/") + 1)));
    if (!match) {
      throw new Error(`No OpenRouter equivalent for '${modelSpec}'.`);
    }
    // Radius picks its own upstreams; a routing suffix is there for this mapping.
    const routing = parsed.providerRouting ? `#${parsed.providerRouting.join(",")}` : "";
    return `openrouter:${match.id}${routing}`;
  }
  return `openrouter:${parsed.provider}/${parsed.modelId}`;
}
