import {
  lazyStream,
  type Api,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";

import { piAiModels } from "../models/pi-ai-models.js";
import type { SubscriptionAuth } from "./auth-store.js";

/**
 * `piAiModels.streamSimple`, paid by the provider's subscription when one is
 * configured. `options.apiKey` (the provider's API key) is the fallback: a
 * subscription attempt that fails before producing any output — usage limit
 * reached, expired login, model not in the plan — is replayed on the API key,
 * and the subscription cools down (see `SubscriptionAuth`). A failure after
 * output started is passed through as is, like any provider error.
 */
export function streamSimpleWithSubscription(
  subscriptions: SubscriptionAuth,
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  if (!subscriptions.covers(model.provider)) {
    return piAiModels.streamSimple(model, context, options);
  }
  return lazyStream(
    model,
    async () => {
      const auth = await subscriptions.getAuth(model.provider, options?.signal);
      if (auth === undefined) {
        return piAiModels.streamSimple(model, context, options);
      }
      // Applied like pi-ai applies a stored login's auth to a request.
      const attemptStream = piAiModels.streamSimple(
        auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model,
        context,
        { ...options, apiKey: auth.apiKey, headers: { ...auth.headers, ...options?.headers } },
      );
      const attempt = attemptStream[Symbol.asyncIterator]();
      // Hold back the opening `start` until the attempt proves itself, so a
      // replay on the API key looks like a single response to the consumer.
      const held: AssistantMessageEvent[] = [];
      for (;;) {
        const next = await attempt.next();
        if (next.done) {
          break;
        }
        const event = next.value;
        if (event.type === "start") {
          held.push(event);
          continue;
        }
        if (event.type === "error" && event.reason === "error" && options?.apiKey) {
          subscriptions.markFailed(model.provider, event.error.errorMessage ?? "unknown error");
          return piAiModels.streamSimple(model, context, options);
        }
        held.push(event);
        break;
      }
      return {
        async *[Symbol.asyncIterator]() {
          yield* held;
          for (let next = await attempt.next(); !next.done; next = await attempt.next()) {
            yield next.value;
          }
        },
        // A stream may end with a result and no terminal event; lazyStream forwards this one.
        result: () => attemptStream.result(),
      };
    },
    undefined,
    options?.signal,
  );
}
