import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";

import type { AuthStore } from "../auth/auth-store.js";
import { streamSimpleWithSubscription } from "../auth/subscription-stream.js";

import { modelCatalog, piAiModels, refreshProviderCatalog } from "./pi-ai-models.js";

import type { Logger } from "../app/logging.js";
import { stripBinaryContent } from "../agent/debug-utils.js";
import { recordUsage } from "../cost/cost-span.js";
import type { LlmCallType } from "../cost/llm-call-type.js";
import { parseModelSpec, type ModelSpec } from "./model-spec.js";
import {
  getOverriddenProviders,
  resolveProviderOverrideModel,
} from "./provider-overrides.js";


export class PiAiModelResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PiAiModelResolutionError";
  }
}

export interface PiAiModelAdapterOptions {
  authStorage?: AuthStore;
}

export interface ResolvedPiAiModel {
  spec: ModelSpec;
  model: Model<Api>;
}

export interface CompleteSimpleOptions {
  callType: LlmCallType;
  logger?: Logger;
  maxChars?: number;
  streamOptions?: Omit<SimpleStreamOptions, "apiKey" | "onPayload">;
}

let supportedProviders: Set<string> | undefined;

function getSupportedProviders(): Set<string> {
  if (!supportedProviders) {
    supportedProviders = new Set<string>(piAiModels.getProviders().map((p) => p.id));
    for (const provider of getOverriddenProviders()) {
      supportedProviders.add(provider);
    }
  }
  return supportedProviders;
}

/**
 * Adapter that enforces strict provider:model specs and resolves them via pi-ai's model registry.
 */
export class PiAiModelAdapter {
  private readonly options: PiAiModelAdapterOptions;

  constructor(options: PiAiModelAdapterOptions = {}) {
    this.options = options;
  }

  async resolve(modelSpec: string): Promise<ResolvedPiAiModel> {
    const spec = parseModelSpec(modelSpec);
    const providers = getSupportedProviders();

    if (!providers.has(spec.provider)) {
      const availableProviders = Array.from(providers).sort().join(", ");
      throw new PiAiModelResolutionError(
        `Unknown provider '${spec.provider}' in model '${spec.raw}'. Available providers: ${availableProviders}`,
      );
    }

    const providerOverrideModel = resolveProviderOverrideModel(
      spec.provider,
      spec.modelId,
      spec.providerRouting,
    );
    if (providerOverrideModel) {
      return { spec, model: providerOverrideModel };
    }

    // A miss can simply mean "released after this process started" — a user can
    // name any model through the `@provider:model` override — so refetch that
    // provider's catalog (throttled) before giving up.
    let model = piAiModels.getModel(spec.provider, spec.modelId);
    if (!model) {
      await refreshProviderCatalog(spec.provider);
      model = piAiModels.getModel(spec.provider, spec.modelId);
    }

    if (!model) {
      const catalogFailure = modelCatalog.getFailure(spec.provider);
      throw new PiAiModelResolutionError(
        `Unknown model '${spec.modelId}' for provider '${spec.provider}' in '${spec.raw}' ` +
          (catalogFailure
            ? `(not in the static registry; pi.dev catalog unavailable: ${catalogFailure}).`
            : `(not in the static registry nor the pi.dev catalog).`),
      );
    }

    return { spec, model };
  }

  async completeSimple(modelSpec: string, context: Context, options: CompleteSimpleOptions): Promise<AssistantMessage> {
    const resolved = await this.resolve(modelSpec);
    const callType = options.callType;
    const logger = options.logger;
    const maxChars = Math.max(500, Math.floor(options.maxChars ?? 120_000));

    try {
      const streamOptions = {
        ...(options.streamOptions ?? {}),
        apiKey: this.options.authStorage
          ? await this.options.authStorage.getApiKey(resolved.spec.provider)
          : undefined,
        onPayload: (payload: unknown) => {
          logger?.debug(`llm_io payload ${callType}`, truncateJson(payload, maxChars));
        },
      };
      const subscriptions = this.options.authStorage?.subscriptions;
      const response = subscriptions?.covers(resolved.model.provider)
        ? await streamSimpleWithSubscription(subscriptions, resolved.model, context, streamOptions).result()
        : await piAiModels.completeSimple(resolved.model, context, streamOptions);

      logger?.debug(`llm_io response ${callType}`, truncateJson(response, maxChars));
      recordUsage(callType, modelSpec, response.usage);
      return response;
    } catch (error) {
      logger?.error(`llm_io error ${callType}`, truncateJson({ error: String(error) }, maxChars));
      throw error;
    }
  }
}

function truncateJson(value: unknown, maxChars: number): string {
  const json = JSON.stringify(stripBinaryContent(value), null, 2) ?? "[unserializable]";
  if (json.length <= maxChars) {
    return json;
  }
  return `${json.slice(0, maxChars)}...[truncated ${json.length - maxChars} chars]`;
}
