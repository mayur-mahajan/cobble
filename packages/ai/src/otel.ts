/**
 * OpenTelemetry instrumentation (PLAN.md §5.3, §16).
 *
 * Only `@opentelemetry/api` is used — with `OTEL_DENO=1` Deno exports the data,
 * otherwise every call here is a no-op. Nothing leaves the machine unless the
 * user configures an endpoint.
 */

import { metrics, SpanStatusCode, trace } from "@opentelemetry/api";
import type { Cost, ModelRef, Usage } from "./types.ts";

const tracer = trace.getTracer("cobble.ai", "0.1.0");
const meter = metrics.getMeter("cobble.ai", "0.1.0");

const tokenCounter = meter.createCounter("cobble.ai.tokens", {
  description: "LLM tokens by direction",
});
const costCounter = meter.createCounter("cobble.ai.cost", {
  description: "LLM spend in USD",
});

export interface ChatSpanResult {
  usage?: Usage;
  cost?: Cost;
  finishReason?: string;
}

export interface ChatSpanHandle {
  record(result: ChatSpanResult): void;
  end(): void;
  fail(error: unknown): void;
}

/**
 * Start a `chat <model>` span for one provider attempt. Explicit start/end
 * rather than a callback, because the work being measured is a generator the
 * caller drives.
 */
export function startChatSpan(model: ModelRef, attempt: number): ChatSpanHandle {
  const span = tracer.startSpan(`chat ${model.model}`);
  span.setAttribute("gen_ai.system", model.provider);
  span.setAttribute("gen_ai.request.model", model.model);
  span.setAttribute("cobble.ai.attempt", attempt);
  let ended = false;

  return {
    record(result) {
      if (result.usage) {
        span.setAttribute("gen_ai.usage.input_tokens", result.usage.inputTokens);
        span.setAttribute("gen_ai.usage.output_tokens", result.usage.outputTokens);
        span.setAttribute("gen_ai.usage.cached_input_tokens", result.usage.cachedInputTokens);
        recordUsage(model, result.usage);
      }
      if (result.cost) {
        span.setAttribute("cobble.cost.total", result.cost.total);
        costCounter.add(result.cost.total, {
          "gen_ai.system": model.provider,
          "gen_ai.request.model": model.model,
        });
      }
      if (result.finishReason) {
        span.setAttribute("gen_ai.response.finish_reason", result.finishReason);
      }
    },
    end() {
      if (ended) return;
      ended = true;
      span.end();
    },
    fail(error) {
      if (ended) return;
      ended = true;
      span.recordException(error instanceof Error ? error : new Error(String(error)));
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
      span.end();
    },
  };
}

/** Wrap one provider attempt in a `chat <model>` span. */
export async function withChatSpan<T>(
  model: ModelRef,
  attempt: number,
  fn: (record: (result: ChatSpanResult) => void) => Promise<T>,
): Promise<T> {
  return await tracer.startActiveSpan(`chat ${model.model}`, async (span) => {
    span.setAttribute("gen_ai.system", model.provider);
    span.setAttribute("gen_ai.request.model", model.model);
    span.setAttribute("cobble.ai.attempt", attempt);

    const record = (result: ChatSpanResult) => {
      if (result.usage) {
        span.setAttribute("gen_ai.usage.input_tokens", result.usage.inputTokens);
        span.setAttribute("gen_ai.usage.output_tokens", result.usage.outputTokens);
        span.setAttribute("gen_ai.usage.cached_input_tokens", result.usage.cachedInputTokens);
        recordUsage(model, result.usage);
      }
      if (result.cost) {
        span.setAttribute("cobble.cost.total", result.cost.total);
        costCounter.add(result.cost.total, {
          "gen_ai.system": model.provider,
          "gen_ai.request.model": model.model,
        });
      }
      if (result.finishReason) {
        span.setAttribute("gen_ai.response.finish_reason", result.finishReason);
      }
    };

    try {
      return await fn(record);
    } catch (error) {
      span.recordException(error instanceof Error ? error : new Error(String(error)));
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      span.end();
    }
  });
}

export function recordUsage(model: ModelRef, usage: Usage): void {
  const base = { "gen_ai.system": model.provider, "gen_ai.request.model": model.model };
  tokenCounter.add(usage.inputTokens, { ...base, "gen_ai.token.direction": "input" });
  tokenCounter.add(usage.outputTokens, { ...base, "gen_ai.token.direction": "output" });
  if (usage.cachedInputTokens > 0) {
    tokenCounter.add(usage.cachedInputTokens, { ...base, "gen_ai.token.direction": "cache_read" });
  }
  if (usage.cacheWriteTokens > 0) {
    tokenCounter.add(usage.cacheWriteTokens, { ...base, "gen_ai.token.direction": "cache_write" });
  }
}

/** Generic span helper used by higher layers (`cobble.<service>.<op>`). */
export async function withSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  fn: () => Promise<T>,
): Promise<T> {
  return await tracer.startActiveSpan(name, async (span) => {
    for (const [k, v] of Object.entries(attributes)) span.setAttribute(k, v);
    try {
      return await fn();
    } catch (error) {
      span.recordException(error instanceof Error ? error : new Error(String(error)));
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}
