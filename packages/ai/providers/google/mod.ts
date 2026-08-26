/**
 * Google Gemini provider — generateContent SSE (PLAN.md §5.5).
 *
 * Gemini delivers function calls whole rather than streamed, and matches tool
 * results back by name + order, so this provider synthesises stable tool-call
 * ids and remembers the call order for the next request.
 */

import { parseSse } from "../../src/sse.ts";
import {
  getFetch,
  httpError,
  mergeHeaders,
  normalizeBaseUrl,
  transportError,
} from "../../src/http.ts";
import { computeCost } from "../../src/catalog.ts";
import { ulid } from "@std/ulid";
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

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com";

/** Thinking-token tiers, shared with the Anthropic budget dialect (§5.5). */
export const THINKING_BUDGETS: Record<string, number> = {
  off: 0,
  low: 2048,
  medium: 8192,
  high: 16384,
};

// deno-lint-ignore no-explicit-any
type Json = any;

/** Gemini's schema dialect rejects the JSON Schema keywords Zod emits. */
export function geminiSchema(schema: JsonSchema): JsonSchema {
  const DROP = new Set([
    "$schema",
    "additionalProperties",
    "$defs",
    "definitions",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "const",
  ]);
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node !== "object" || node === null) return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (DROP.has(k)) continue;
      out[k] = walk(v);
    }
    return out;
  };
  return walk(schema) as JsonSchema;
}

export function buildGoogleBody(req: ChatRequest, info?: ModelInfo): Json {
  const contents: Json[] = [];
  const systemParts: Json[] = [];

  for (const message of req.messages) {
    if (message.role === "system") {
      for (const part of message.content) {
        if (part.type === "text" && part.text !== "") systemParts.push({ text: part.text });
      }
      continue;
    }

    const parts: Json[] = [];
    for (const part of message.content) {
      switch (part.type) {
        case "text":
          if (part.text !== "") parts.push({ text: part.text });
          break;
        case "image":
          parts.push({ inlineData: { mimeType: part.mediaType, data: part.data } });
          break;
        case "reasoning":
          if (part.text !== "") parts.push({ text: part.text, thought: true });
          break;
        case "tool-call":
          parts.push({
            functionCall: { name: part.toolName, args: part.args ?? {} },
          });
          break;
        case "tool-result":
          parts.push({
            functionResponse: {
              name: part.toolName,
              response: {
                output: part.content
                  .map((c) => c.type === "text" ? c.text : `[image ${c.mediaType}]`)
                  .join("\n"),
                ...(part.isError ? { error: true } : {}),
              },
            },
          });
          break;
      }
    }
    if (parts.length === 0) continue;

    // Tool results ride on the user turn, like every other non-model content.
    contents.push({ role: message.role === "assistant" ? "model" : "user", parts });
  }

  const body: Json = { contents };
  if (systemParts.length > 0) body.systemInstruction = { parts: systemParts };

  const generationConfig: Json = {};
  if (req.maxOutputTokens ?? info?.maxOutputTokens) {
    generationConfig.maxOutputTokens = req.maxOutputTokens ?? info?.maxOutputTokens;
  }
  if (req.temperature !== undefined) generationConfig.temperature = req.temperature;

  const effort = req.reasoning?.effort ?? "off";
  if (info?.thinkingStyle === "budget") {
    generationConfig.thinkingConfig = {
      thinkingBudget: THINKING_BUDGETS[effort] ?? 0,
      includeThoughts: effort !== "off",
    };
  }
  if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;

  if (req.tools && req.tools.length > 0) {
    body.tools = [{
      functionDeclarations: req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: geminiSchema(t.inputSchema),
      })),
    }];
  }
  if (req.toolChoice && req.toolChoice !== "auto") {
    const mode = req.toolChoice === "none" ? "NONE" : req.toolChoice === "required" ? "ANY" : "ANY";
    body.toolConfig = {
      functionCallingConfig: {
        mode,
        ...(typeof req.toolChoice === "object"
          ? { allowedFunctionNames: [req.toolChoice.name] }
          : {}),
      },
    };
  }

  for (const [k, v] of Object.entries(req.providerOptions?.google ?? {})) body[k] = v;
  return body;
}

function usageFrom(raw: Json | undefined): Usage {
  const u = raw ?? {};
  const cached = Number(u.cachedContentTokenCount ?? 0);
  return {
    inputTokens: Math.max(0, Number(u.promptTokenCount ?? 0) - cached),
    outputTokens: Number(u.candidatesTokenCount ?? 0) + Number(u.thoughtsTokenCount ?? 0),
    cachedInputTokens: cached,
    cacheWriteTokens: 0,
    reasoningTokens: Number(u.thoughtsTokenCount ?? 0),
  };
}

function mapFinish(reason: string | undefined, hadToolCall: boolean): FinishReason {
  switch (reason) {
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "PROHIBITED_CONTENT":
      return "content-filter";
    case "STOP":
      return hadToolCall ? "tool-calls" : "stop";
    default:
      return hadToolCall ? "tool-calls" : "stop";
  }
}

export class GoogleProvider implements Provider {
  readonly id = "google";

  models(): Promise<ModelInfo[]> {
    return Promise.resolve([]);
  }

  async *stream(req: ChatRequest, env: ProviderEnv): AsyncGenerator<StreamEvent> {
    const base = normalizeBaseUrl(env.baseUrl ?? DEFAULT_BASE_URL);
    const url = `${base}/v1beta/models/${req.model.model}:streamGenerateContent?alt=sse`;
    const body = buildGoogleBody(req, env.modelInfo);

    let res: Response;
    try {
      res = await getFetch()(url, {
        method: "POST",
        headers: mergeHeaders({
          "content-type": "application/json",
          "x-goog-api-key": env.apiKey ?? "",
        }, env.headers),
        body: JSON.stringify(body),
        signal: req.abortSignal,
      });
    } catch (error) {
      throw transportError(error, this.id);
    }
    if (!res.ok || !res.body) throw await httpError(res, this.id);

    yield { type: "start", model: req.model };

    let textId: string | undefined;
    let reasoningId: string | undefined;
    let blockSeq = 0;
    let toolSeq = 0;
    let hadToolCall = false;
    let usage: Usage = usageFrom(undefined);
    let finishReason: string | undefined;

    const closeText = function* (): Generator<StreamEvent> {
      if (textId) {
        yield { type: "text-end", id: textId };
        textId = undefined;
      }
    };
    const closeReasoning = function* (): Generator<StreamEvent> {
      if (reasoningId) {
        yield { type: "reasoning-end", id: reasoningId };
        reasoningId = undefined;
      }
    };

    for await (const message of parseSse(res.body)) {
      if (message.data === "[DONE]") continue;
      let event: Json;
      try {
        event = JSON.parse(message.data);
      } catch {
        continue;
      }

      if (event.error) {
        yield {
          type: "error",
          error: new AiError("E_PROVIDER", `google: ${event.error.message ?? "stream error"}`, {
            provider: this.id,
          }),
        };
        return;
      }

      if (event.usageMetadata) usage = usageFrom(event.usageMetadata);

      const candidate = event.candidates?.[0];
      if (!candidate) continue;
      if (candidate.finishReason) finishReason = String(candidate.finishReason);

      for (const part of candidate.content?.parts ?? []) {
        if (part.functionCall) {
          yield* closeText();
          yield* closeReasoning();
          hadToolCall = true;
          const id = String(blockSeq++);
          // Gemini matches results by name + order; the ulid keeps ids unique
          // while the ordinal prefix preserves that ordering for the projection.
          const toolCallId = `${part.functionCall.name}_${toolSeq++}_${ulid()}`;
          yield {
            type: "tool-call-start",
            id,
            toolCallId,
            toolName: String(part.functionCall.name),
          };
          yield {
            type: "tool-call-end",
            id,
            toolCallId,
            args: part.functionCall.args ?? {},
          };
          continue;
        }

        const text = typeof part.text === "string" ? part.text : "";
        if (text === "") continue;

        if (part.thought) {
          yield* closeText();
          if (!reasoningId) {
            reasoningId = String(blockSeq++);
            yield { type: "reasoning-start", id: reasoningId };
          }
          yield { type: "reasoning-delta", id: reasoningId, delta: text };
        } else {
          yield* closeReasoning();
          if (!textId) {
            textId = String(blockSeq++);
            yield { type: "text-start", id: textId };
          }
          yield { type: "text-delta", id: textId, delta: text };
        }
      }
    }

    yield* closeText();
    yield* closeReasoning();
    yield {
      type: "finish",
      finishReason: mapFinish(finishReason, hadToolCall),
      usage,
      cost: computeCost(usage, env.modelInfo),
      providerMetadata: { finishReason },
    };
  }
}

export const google: Provider = new GoogleProvider();
