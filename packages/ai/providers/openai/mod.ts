/**
 * OpenAI provider — Responses API (PLAN.md §5.5).
 *
 * Reasoning items round-trip through `encrypted_content` so a multi-step tool
 * loop keeps the model's own chain intact across requests.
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
  type JsonSchema,
  type ModelInfo,
  type Provider,
  type ProviderEnv,
  type StreamEvent,
  type Usage,
} from "../../src/types.ts";

const DEFAULT_BASE_URL = "https://api.openai.com";

// deno-lint-ignore no-explicit-any
type Json = any;

/**
 * The Responses API requires strict schemas to close every object and mark every
 * property required. Applied recursively so nested objects comply too.
 */
export function strictSchema(schema: JsonSchema): JsonSchema {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node !== "object" || node === null) return node;

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = walk(v);

    if (out.type === "object" || out.properties) {
      out.additionalProperties = false;
      const properties = (out.properties ?? {}) as Record<string, unknown>;
      out.required = Object.keys(properties);
    }
    return out;
  };
  const result = walk(schema) as JsonSchema;
  if (!result.type) result.type = "object";
  return result;
}

export function buildOpenAiBody(req: ChatRequest, info?: ModelInfo): Json {
  const input: Json[] = [];
  let instructions = "";

  for (const message of req.messages) {
    if (message.role === "system") {
      const text = message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n\n");
      instructions = instructions ? `${instructions}\n\n${text}` : text;
      continue;
    }

    const contentParts: Json[] = [];
    for (const part of message.content) {
      switch (part.type) {
        case "text":
          if (part.text === "") break;
          contentParts.push({
            type: message.role === "assistant" ? "output_text" : "input_text",
            text: part.text,
          });
          break;
        case "image":
          contentParts.push({
            type: "input_image",
            image_url: `data:${part.mediaType};base64,${part.data}`,
          });
          break;
        case "reasoning":
          // `signature` carries the provider's encrypted reasoning payload.
          input.push({
            type: "reasoning",
            summary: part.text ? [{ type: "summary_text", text: part.text }] : [],
            ...(part.signature ? { encrypted_content: part.signature } : {}),
          });
          break;
        case "tool-call":
          input.push({
            type: "function_call",
            call_id: part.toolCallId,
            name: part.toolName,
            arguments: JSON.stringify(part.args ?? {}),
          });
          break;
        case "tool-result":
          input.push({
            type: "function_call_output",
            call_id: part.toolCallId,
            output: part.content
              .map((c) => c.type === "text" ? c.text : `[image ${c.mediaType}]`)
              .join("\n"),
          });
          break;
      }
    }

    if (contentParts.length > 0) {
      input.push({
        role: message.role === "assistant" ? "assistant" : "user",
        content: contentParts,
      });
    }
  }

  const body: Json = {
    model: req.model.model,
    input,
    stream: true,
    store: false,
  };
  if (instructions) body.instructions = instructions;
  if (req.maxOutputTokens ?? info?.maxOutputTokens) {
    body.max_output_tokens = req.maxOutputTokens ?? info?.maxOutputTokens;
  }
  if (req.temperature !== undefined && info?.thinkingStyle !== "effort") {
    body.temperature = req.temperature;
  }

  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: strictSchema(t.inputSchema),
      strict: true,
    }));
  }
  if (req.toolChoice && req.toolChoice !== "auto") {
    body.tool_choice = typeof req.toolChoice === "string"
      ? req.toolChoice
      : { type: "function", name: req.toolChoice.name };
  }

  const effort = req.reasoning?.effort;
  if (effort && effort !== "off" && info?.thinkingStyle === "effort") {
    body.reasoning = { effort, summary: "auto" };
    body.include = ["reasoning.encrypted_content"];
  }

  for (const [k, v] of Object.entries(req.providerOptions?.openai ?? {})) body[k] = v;
  return body;
}

function usageFrom(raw: Json | undefined): Usage {
  const u = raw ?? {};
  const cached = Number(u.input_tokens_details?.cached_tokens ?? 0);
  const reasoning = Number(u.output_tokens_details?.reasoning_tokens ?? 0);
  return {
    inputTokens: Math.max(0, Number(u.input_tokens ?? 0) - cached),
    outputTokens: Number(u.output_tokens ?? 0),
    cachedInputTokens: cached,
    cacheWriteTokens: 0,
    reasoningTokens: reasoning,
  };
}

function mapStatus(status: string | undefined, hadToolCall: boolean): FinishReason {
  if (status === "incomplete") return "length";
  if (hadToolCall) return "tool-calls";
  return "stop";
}

export class OpenAiProvider implements Provider {
  readonly id = "openai";

  models(): Promise<ModelInfo[]> {
    return Promise.resolve([]);
  }

  async *stream(req: ChatRequest, env: ProviderEnv): AsyncGenerator<StreamEvent> {
    const base = normalizeBaseUrl(env.baseUrl ?? DEFAULT_BASE_URL);
    const body = buildOpenAiBody(req, env.modelInfo);

    let res: Response;
    try {
      res = await getFetch()(`${base}/v1/responses`, {
        method: "POST",
        headers: mergeHeaders({
          "content-type": "application/json",
          authorization: `Bearer ${env.apiKey ?? ""}`,
        }, env.headers),
        body: JSON.stringify(body),
        signal: req.abortSignal,
      });
    } catch (error) {
      throw transportError(error, this.id);
    }
    if (!res.ok || !res.body) throw await httpError(res, this.id);

    yield { type: "start", model: req.model };

    /** Output-item index → open block. */
    const textOpen = new Set<string>();
    const reasoningOpen = new Set<string>();
    const toolCalls = new Map<string, { toolCallId: string; toolName: string; args: string }>();
    let hadToolCall = false;
    let usage: Usage | undefined;
    let status: string | undefined;

    for await (const message of parseSse(res.body)) {
      if (message.data === "[DONE]") continue;
      let event: Json;
      try {
        event = JSON.parse(message.data);
      } catch {
        continue;
      }

      const id = String(event.output_index ?? event.item_id ?? 0);

      switch (event.type) {
        case "response.output_item.added": {
          const item = event.item ?? {};
          if (item.type === "function_call") {
            hadToolCall = true;
            toolCalls.set(id, {
              toolCallId: String(item.call_id ?? item.id),
              toolName: String(item.name),
              args: "",
            });
            yield {
              type: "tool-call-start",
              id,
              toolCallId: String(item.call_id ?? item.id),
              toolName: String(item.name),
            };
          } else if (item.type === "reasoning") {
            reasoningOpen.add(id);
            yield { type: "reasoning-start", id };
          } else if (item.type === "message") {
            textOpen.add(id);
            yield { type: "text-start", id };
          }
          break;
        }

        case "response.output_text.delta":
          if (!textOpen.has(id)) {
            textOpen.add(id);
            yield { type: "text-start", id };
          }
          yield { type: "text-delta", id, delta: String(event.delta ?? "") };
          break;

        case "response.reasoning_summary_text.delta":
          if (!reasoningOpen.has(id)) {
            reasoningOpen.add(id);
            yield { type: "reasoning-start", id };
          }
          yield { type: "reasoning-delta", id, delta: String(event.delta ?? "") };
          break;

        case "response.function_call_arguments.delta": {
          const call = toolCalls.get(id);
          if (!call) break;
          const chunk = String(event.delta ?? "");
          call.args += chunk;
          yield { type: "tool-call-delta", id, argsTextDelta: chunk };
          break;
        }

        case "response.output_item.done": {
          const item = event.item ?? {};
          if (item.type === "function_call") {
            const call = toolCalls.get(id);
            const argsText = call?.args || String(item.arguments ?? "");
            let args: unknown;
            try {
              args = parseToolArgs(argsText, this.id, call?.toolName ?? String(item.name));
            } catch (error) {
              yield { type: "error", error: error as AiError };
              return;
            }
            toolCalls.delete(id);
            yield {
              type: "tool-call-end",
              id,
              toolCallId: call?.toolCallId ?? String(item.call_id ?? item.id),
              args,
            };
          } else if (item.type === "reasoning") {
            reasoningOpen.delete(id);
            yield {
              type: "reasoning-end",
              id,
              signature: item.encrypted_content ? String(item.encrypted_content) : undefined,
            };
          } else if (item.type === "message") {
            textOpen.delete(id);
            yield { type: "text-end", id };
          }
          break;
        }

        case "response.completed":
        case "response.incomplete": {
          status = String(event.response?.status ?? "completed");
          usage = usageFrom(event.response?.usage);
          for (const open of textOpen) yield { type: "text-end", id: open };
          for (const open of reasoningOpen) yield { type: "reasoning-end", id: open };
          const finalUsage = usage;
          yield {
            type: "finish",
            finishReason: mapStatus(status, hadToolCall),
            usage: finalUsage,
            cost: computeCost(finalUsage, env.modelInfo),
            providerMetadata: { status },
          };
          return;
        }

        case "response.failed":
        case "error": {
          const detail = event.response?.error ?? event.error ?? {};
          yield {
            type: "error",
            error: new AiError("E_PROVIDER", `openai: ${detail.message ?? "stream error"}`, {
              provider: this.id,
            }),
          };
          return;
        }

        default:
          break;
      }
    }

    const finalUsage = usage ?? usageFrom(undefined);
    yield {
      type: "finish",
      finishReason: status ? mapStatus(status, hadToolCall) : "error",
      usage: finalUsage,
      cost: computeCost(finalUsage, env.modelInfo),
    };
  }
}

export const openai: Provider = new OpenAiProvider();
