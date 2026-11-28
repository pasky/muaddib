export interface ModelSpec {
  provider: string;
  modelId: string;
  raw: string;
  /** OpenRouter provider routing slugs (parsed from `#slug1,slug2` suffix). */
  providerRouting?: string[];
}

export type ModelSpecErrorCode =
  | "MODEL_SPEC_EMPTY"
  | "MODEL_SPEC_MISSING_COLON"
  | "MODEL_SPEC_EMPTY_PROVIDER"
  | "MODEL_SPEC_EMPTY_MODEL";

export class ModelSpecError extends Error {
  readonly code: ModelSpecErrorCode;

  constructor(code: ModelSpecErrorCode, message: string) {
    super(message);
    this.name = "ModelSpecError";
    this.code = code;
  }
}

const MODEL_SPEC_EXAMPLE = "provider:model";

/** Bare model name for display: `openrouter:google/gemini-4-neon#vertex` -> `gemini-4-neon`. */
export function modelStrCore(model: unknown): string {
  return String(model).replace(/(?:[-.\w]*:)?(?:[-.\w]*\/)?([-.\w]+)(?:#[-\w,/]*)?/, "$1");
}

/**
 * Validate a configured model list (e.g. refusalFallbackModels): must be an
 * array of fully-qualified specs.  `label` names the config key in errors.
 */
export function parseModelSpecList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((m) => typeof m !== "string")) {
    throw new Error(`${label} must be an array of ${MODEL_SPEC_EXAMPLE} strings (or []).`);
  }
  value.forEach(parseModelSpec);
  return value;
}

export function parseModelSpec(input: string): ModelSpec {
  const raw = (input ?? "").trim();
  if (!raw) {
    throw new ModelSpecError(
      "MODEL_SPEC_EMPTY",
      `Model spec is required and must be fully qualified as ${MODEL_SPEC_EXAMPLE}.`,
    );
  }

  const colonIndex = raw.indexOf(":");
  if (colonIndex < 0) {
    throw new ModelSpecError(
      "MODEL_SPEC_MISSING_COLON",
      `Model '${raw}' must be fully qualified as ${MODEL_SPEC_EXAMPLE}.`,
    );
  }

  const provider = raw.slice(0, colonIndex).trim();
  const modelId = raw.slice(colonIndex + 1).trim();

  if (!provider) {
    throw new ModelSpecError(
      "MODEL_SPEC_EMPTY_PROVIDER",
      `Model '${raw}' has an empty provider segment; expected ${MODEL_SPEC_EXAMPLE}.`,
    );
  }

  if (!modelId) {
    throw new ModelSpecError(
      "MODEL_SPEC_EMPTY_MODEL",
      `Model '${raw}' has an empty model segment; expected ${MODEL_SPEC_EXAMPLE}.`,
    );
  }

  // Parse optional #slug1,slug2 provider routing suffix.
  const hashIndex = modelId.indexOf("#");
  if (hashIndex < 0) {
    return { provider, modelId, raw };
  }

  const routingSuffix = modelId.slice(hashIndex + 1).trim();
  const baseModelId = modelId.slice(0, hashIndex).trim();

  if (!baseModelId) {
    throw new ModelSpecError(
      "MODEL_SPEC_EMPTY_MODEL",
      `Model '${raw}' has an empty model segment before '#'; expected ${MODEL_SPEC_EXAMPLE}.`,
    );
  }

  if (!routingSuffix) {
    return { provider, modelId: baseModelId, raw };
  }

  const providerRouting = routingSuffix.split(",").map((s) => s.trim()).filter(Boolean);
  return { provider, modelId: baseModelId, raw, providerRouting: providerRouting.length ? providerRouting : undefined };
}
