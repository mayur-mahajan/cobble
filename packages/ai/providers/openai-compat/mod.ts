/**
 * OpenAI-compatible provider — Chat Completions dialect (PLAN.md §5.5).
 *
 * The lowest common denominator for Ollama, LM Studio, Groq, DeepSeek, and
 * OpenRouter. One instance per configured endpoint, each with its own provider
 * id so `ModelRef.provider` stays unambiguous.
 */

import { parseSse } from "../../src/sse.ts";
import {
  getFetch,
  httpError,
  mergeHeaders,
  normalizeBaseUrl,
  parseToolArgs,
  transportError,
} from "../../src/http.ts";
import { computeCost } from "../../src/catalog.ts";
import {
  AiError,
  type ChatRequest,
  type FinishReason,
  type ModelInfo,
  type Provider,
  type ProviderEnv,
  type StreamEvent,
  type Usage,
} from "../../src/types.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

export interface CompatConfig {
  id: string;
  baseUrl: string;
  apiKey?: string;
  /** Models from settings; discovery via `GET /v1/models` is merged when it works. */
  models?: ModelInfo[];
}

export function buildCompatBody(req: ChatRequest, info?: ModelInfo): Json {
  const messages: Json[] = [];

  for (const message of req.messages) {
    if (message.role === "system") {
      const text = message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text).join("\n\n");
      if (text) messages.push({ role: "system", content: text });
      continue;
    }

    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type !== "tool-result") continue;
        messages.push({
          role: "tool",
          tool_call_id: part.toolCallId,
          content: part.content
            .map((c) => c.type === "text" ? c.text : `[image ${c.mediaType}]`)
            .join("\n"),
        });
      }
      continue;
    }

    if (message.role === "assistant") {
      const text = message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text).join("");
      const toolCalls = message.content
        .filter((p) => p.type === "tool-call")
        .map((p, i) => ({
          index: i,
          id: p.toolCallId,
          type: "function",
          function: { name: p.toolName, arguments: JSON.stringify(p.args ?? {}) },
        }));
      const entry: Json = { role: "assistant", content: text || null };
      if (toolCalls.length > 0) entry.tool_calls = toolCalls;
      messages.push(entry);
      continue;
    }

    // user
    const hasImage = message.content.some((p) => p.type === "image");
    if (!hasImage) {
      const text = message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text).join("\n");
      messages.push({ role: "user", content: text });
    } else {
      messages.push({
        role: "user",
        content: message.content.flatMap((p): Json[] =>
          p.type === "text"
            ? [{ type: "text", text: p.text }]
            : p.type === "image"
            ? [{ type: "image_url", image_url: { url: `data:${p.mediaType};base64,${p.data}` } }]
            : []
        ),
      });
    }
  }

  const body: Json = {
    model: req.model.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (req.maxOutputTokens ?? info?.maxOutputTokens) {
    body.max_tokens = req.maxOutputTokens ?? info?.maxOutputTokens;
  }
  if (req.temperature !== undefined) body.temperature = req.temperature;

  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
  }
  if (req.toolChoice && req.toolChoice !== "auto") {
    body.tool_choice = typeof req.toolChoice === "string"
      ? req.toolChoice
      : { type: "function", function: { name: req.toolChoice.name } };
  }

  for (const [k, v] of Object.entries(req.providerOptions?.compat ?? {})) body[k] = v;
  return body;
}

function usageFrom(raw: Json | undefined): Usage | undefined {
  if (!raw) return undefined;
  const cached = Number(raw.prompt_tokens_details?.cached_tokens ?? 0);
  return {
    inputTokens: Math.max(0, Number(raw.prompt_tokens ?? 0) - cached),
    outputTokens: Number(raw.completion_tokens ?? 0),
    cachedInputTokens: cached,
    cacheWriteTokens: 0,
    reasoningTokens: Number(raw.completion_tokens_details?.reasoning_tokens ?? 0),
  };
}

function mapFinish(reason: string | undefined): FinishReason {
  switch (reason) {
    case "length":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool-calls";
    case "content_filter":
      return "content-filter";
    default:
      return "stop";
  }
}

export class OpenAiCompatProvider implements Provider {
  readonly id: string;
  private readonly config: CompatConfig;

  constructor(config: CompatConfig) {
    this.id = config.id;
    this.config = config;
  }

  /** Configured models, merged with `GET /v1/models` when the endpoint offers it. */
  async models(): Promise<ModelInfo[]> {
    const configured = this.config.models ?? [];
    try {
      const res = await getFetch()(`${normalizeBaseUrl(this.config.baseUrl)}/v1/models`, {
        headers: mergeHeaders(
          this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : undefined,
        ),
      });
      if (!res.ok) return configured;
      const json = await res.json() as Json;
      const known = new Set(configured.map((m) => m.ref.model));
      const discovered: ModelInfo[] = (json.data ?? [])
        .map((m: Json) => String(m.id))
        .filter((id: string) => !known.has(id))
        .map((id: string) => ({
          ref: { provider: this.id, model: id },
          displayName: id,
          contextWindow: 128000,
          maxOutputTokens: 8192,
          supports: { tools: true, images: false, reasoning: false, promptCaching: false },
          thinkingStyle: "none" as const,
        }));
      return [...configured, ...discovered];
    } catch {
      return configured;
    }
  }

  async *stream(req: ChatRequest, env: ProviderEnv): AsyncGenerator<StreamEvent> {
    const base = normalizeBaseUrl(env.baseUrl ?? this.config.baseUrl);
    const apiKey = env.apiKey ?? this.config.apiKey;
    const body = buildCompatBody(req, env.modelInfo);

    let res: Response;
    try {
      res = await getFetch()(`${base}/chat/completions`, {
        method: "POST",
        headers: mergeHeaders({
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        }, env.headers),
        body: JSON.stringify(body),
        signal: req.abortSignal,
      });
    } catch (error) {
      throw transportError(error, this.id);
    }
    if (!res.ok || !res.body) throw await httpError(res, this.id);

    yield { type: "start", model: req.model };

    let textOpen = false;
    let reasoningOpen = false;
    const calls = new Map<
      number,
      { id: string; toolCallId: string; toolName: string; args: string }
    >();
    let finishReason: string | undefined;
    let usage: Usage | undefined;
    let blockSeq = 0;

    for await (const message of parseSse(res.body)) {
      if (message.data === "[DONE]") break;
      let event: Json;
      try {
        event = JSON.parse(message.data);
      } catch {
        continue;
      }

      if (event.error) {
        yield {
          type: "error",
          error: new AiError("E_PROVIDER", `${this.id}: ${event.error.message ?? "stream error"}`, {
            provider: this.id,
          }),
        };
        return;
      }

      usage = usageFrom(event.usage) ?? usage;

      const choice = event.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = String(choice.finish_reason);

      const delta = choice.delta ?? {};

      // Some endpoints (DeepSeek, Groq) stream a separate reasoning channel.
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === "string" && reasoning !== "") {
        if (!reasoningOpen) {
          reasoningOpen = true;
          yield { type: "reasoning-start", id: "reasoning" };
        }
        yield { type: "reasoning-delta", id: "reasoning", delta: reasoning };
      }

      if (typeof delta.content === "string" && delta.content !== "") {
        if (reasoningOpen) {
          reasoningOpen = false;
          yield { type: "reasoning-end", id: "reasoning" };
        }
        if (!textOpen) {
          textOpen = true;
          yield { type: "text-start", id: "text" };
        }
        yield { type: "text-delta", id: "text", delta: delta.content };
      }

      for (const call of delta.tool_calls ?? []) {
        const index = Number(call.index ?? 0);
        let state = calls.get(index);
        if (!state) {
          state = {
            id: String(blockSeq++),
            toolCallId: String(call.id ?? `call_${index}`),
            toolName: String(call.function?.name ?? ""),
            args: "",
          };
          calls.set(index, state);
          yield {
            type: "tool-call-start",
            id: state.id,
            toolCallId: state.toolCallId,
            toolName: state.toolName,
          };
        }
        if (call.id && state.toolCallId.startsWith("call_")) state.toolCallId = String(call.id);
        if (call.function?.name && !state.toolName) state.toolName = String(call.function.name);
        const chunk = String(call.function?.arguments ?? "");
        if (chunk !== "") {
          state.args += chunk;
          yield { type: "tool-call-delta", id: state.id, argsTextDelta: chunk };
        }
      }
    }

    if (textOpen) yield { type: "text-end", id: "text" };
    if (reasoningOpen) yield { type: "reasoning-end", id: "reasoning" };

    for (const state of [...calls.values()].sort((a, b) => Number(a.id) - Number(b.id))) {
      let args: unknown;
      try {
        args = parseToolArgs(state.args, this.id, state.toolName);
      } catch (error) {
        yield { type: "error", error: error as AiError };
        return;
      }
      yield { type: "tool-call-end", id: state.id, toolCallId: state.toolCallId, args };
    }

    // Endpoints that omit usage get zeros plus a costUnknown marker.
    const finalUsage: Usage = usage ??
      {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      };
    const cost = usage
      ? computeCost(finalUsage, env.modelInfo)
      : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUnknown: true };

    yield {
      type: "finish",
      finishReason: mapFinish(finishReason),
      usage: finalUsage,
      cost,
      providerMetadata: { finishReason },
    };
  }
}

export function openaiCompat(config: CompatConfig): Provider {
  return new OpenAiCompatProvider(config);
}
