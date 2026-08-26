/**
 * Anthropic provider — Messages API (PLAN.md §5.5).
 *
 * Deviation from the plan, deliberate: §5.5 specifies
 * `reasoning.effort → thinking:{type:"enabled", budget_tokens}`. That mapping is
 * rejected with a 400 on every current Claude model (Opus 5 / 4.8 / 4.7,
 * Sonnet 5, Fable 5), where the reasoning surface is
 * `thinking:{type:"adaptive"}` + `output_config.effort`. Both dialects are
 * implemented and selected by the model's `thinkingStyle` in the catalog, so
 * older `budget` models keep the plan's exact tier constants.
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
  type ChatMessage,
  type ChatRequest,
  type ContentPart,
  type FinishReason,
  type ModelInfo,
  type Provider,
  type ProviderEnv,
  type StreamEvent,
  type Usage,
} from "../../src/types.ts";

export const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_BASE_URL = "https://api.anthropic.com";
const DEFAULT_MAX_TOKENS = 32000;

/** Thinking-token tiers for pre-4.6 models (PLAN.md §5.5). */
export const THINKING_BUDGETS: Record<string, number> = {
  off: 0,
  low: 2048,
  medium: 8192,
  high: 16384,
};

// deno-lint-ignore no-explicit-any
type Json = any;

interface BlockState {
  kind: "text" | "reasoning" | "tool-call" | "ignored";
  id: string;
  toolCallId?: string;
  toolName?: string;
  argsText: string;
  signature?: string;
}

function cacheControl(): Json {
  return { type: "ephemeral" };
}

function toAnthropicContent(part: ContentPart): Json | undefined {
  switch (part.type) {
    case "text":
      return part.text === "" ? undefined : { type: "text", text: part.text };
    case "image":
      return {
        type: "image",
        source: { type: "base64", media_type: part.mediaType, data: part.data },
      };
    case "reasoning":
      return part.signature
        ? { type: "thinking", thinking: part.text, signature: part.signature }
        : { type: "text", text: part.text };
    case "tool-call":
      return {
        type: "tool_use",
        id: part.toolCallId,
        name: part.toolName,
        input: part.args ?? {},
      };
    case "tool-result":
      return {
        type: "tool_result",
        tool_use_id: part.toolCallId,
        ...(part.isError ? { is_error: true } : {}),
        content: part.content.map((c) =>
          c.type === "text" ? { type: "text", text: c.text } : {
            type: "image",
            source: { type: "base64", media_type: c.mediaType, data: c.data },
          }
        ),
      };
  }
}

interface BuiltMessages {
  system: Json[];
  messages: Json[];
}

function buildMessages(messages: ChatMessage[]): BuiltMessages {
  const system: Json[] = [];
  const out: Json[] = [];

  for (const message of messages) {
    if (message.role === "system") {
      for (const part of message.content) {
        if (part.type === "text" && part.text !== "") {
          system.push({ type: "text", text: part.text });
        }
      }
      continue;
    }

    // Tool results are user-role blocks on this API.
    const role = message.role === "assistant" ? "assistant" : "user";
    const content = message.content
      .map(toAnthropicContent)
      .filter((b): b is Json => b !== undefined);
    if (content.length === 0) continue;

    const entry: Json = { role, content };
    const explicit = message.providerOptions?.anthropic?.cacheControl;
    if (explicit) entry.__explicitCache = explicit;
    out.push(entry);
  }

  return { system, messages: out };
}

/**
 * Automatic prompt caching (§5.5): breakpoints on the last system block, the
 * last tool spec, and the final content block of the last two user messages —
 * the four-breakpoint budget the API allows.
 */
function applyCaching(built: BuiltMessages, tools: Json[]): void {
  const lastSystem = built.system.at(-1);
  if (lastSystem) lastSystem.cache_control = cacheControl();

  const lastTool = tools.at(-1);
  if (lastTool) lastTool.cache_control = cacheControl();

  const userIndices: number[] = [];
  built.messages.forEach((m, i) => {
    if (m.role === "user") userIndices.push(i);
  });

  for (const index of userIndices.slice(-2)) {
    const message = built.messages[index];
    const block = message.content.at(-1);
    if (block) block.cache_control = cacheControl();
  }
}

function applyExplicitCaching(built: BuiltMessages): void {
  for (const message of built.messages) {
    const explicit = message.__explicitCache;
    delete message.__explicitCache;
    if (!explicit) continue;
    const block = message.content.at(-1);
    if (block) block.cache_control = explicit;
  }
}

function stripInternal(built: BuiltMessages): void {
  for (const message of built.messages) delete message.__explicitCache;
}

function mapStopReason(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
    case "pause_turn":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool-calls";
    case "refusal":
      return "content-filter";
    default:
      return "stop";
  }
}

export function buildAnthropicBody(req: ChatRequest, info?: ModelInfo): Json {
  const built = buildMessages(req.messages);
  const tools: Json[] = (req.tools ?? []).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
  }));

  const cacheMode = req.providerOptions?.anthropic?.cache;
  if (cacheMode !== "off") applyCaching(built, tools);
  applyExplicitCaching(built);
  stripInternal(built);

  const maxTokens = req.maxOutputTokens ??
    Math.min(info?.maxOutputTokens ?? DEFAULT_MAX_TOKENS, DEFAULT_MAX_TOKENS);

  const body: Json = {
    model: req.model.model,
    max_tokens: maxTokens,
    messages: built.messages,
    stream: true,
  };
  if (built.system.length > 0) body.system = built.system;
  if (tools.length > 0) body.tools = tools;

  if (req.toolChoice && req.toolChoice !== "auto") {
    body.tool_choice = typeof req.toolChoice === "string"
      ? { type: req.toolChoice === "required" ? "any" : "none" }
      : { type: "tool", name: req.toolChoice.name };
  }

  const style = info?.thinkingStyle ?? "adaptive";
  const effort = req.reasoning?.effort ?? "off";
  let thinkingEnabled = false;

  if (style === "adaptive") {
    if (effort === "off") {
      body.thinking = { type: "disabled" };
    } else {
      body.thinking = { type: "adaptive", display: "summarized" };
      body.output_config = { effort };
      thinkingEnabled = true;
    }
  } else if (style === "budget" && effort !== "off") {
    // Budget must stay strictly below max_tokens and above the 1024 minimum.
    const budget = Math.max(1024, Math.min(THINKING_BUDGETS[effort] ?? 0, maxTokens - 1024));
    body.thinking = { type: "enabled", budget_tokens: budget };
    thinkingEnabled = true;
  }

  // Sampling params are rejected on adaptive models and must be 1 when thinking
  // is on elsewhere — so only send temperature when neither applies.
  if (req.temperature !== undefined && style !== "adaptive" && !thinkingEnabled) {
    body.temperature = req.temperature;
  }

  for (const [k, v] of Object.entries(req.providerOptions?.anthropic ?? {})) {
    if (k === "cache" || k === "cacheControl") continue;
    body[k] = v;
  }

  return body;
}

function usageFrom(start: Json | undefined, delta: Json | undefined): Usage {
  const s = start ?? {};
  const d = delta ?? {};
  return {
    inputTokens: Number(s.input_tokens ?? d.input_tokens ?? 0),
    outputTokens: Number(d.output_tokens ?? s.output_tokens ?? 0),
    cachedInputTokens: Number(s.cache_read_input_tokens ?? d.cache_read_input_tokens ?? 0),
    cacheWriteTokens: Number(s.cache_creation_input_tokens ?? d.cache_creation_input_tokens ?? 0),
    reasoningTokens: 0,
  };
}

export class AnthropicProvider implements Provider {
  readonly id = "anthropic";

  models(): Promise<ModelInfo[]> {
    // Live discovery is optional; the YAML catalog is the source of record and
    // `Catalog.refresh()` tolerates an empty result.
    return Promise.resolve([]);
  }

  async *stream(req: ChatRequest, env: ProviderEnv): AsyncGenerator<StreamEvent> {
    const base = normalizeBaseUrl(env.baseUrl ?? DEFAULT_BASE_URL);
    const body = buildAnthropicBody(req, env.modelInfo);

    let res: Response;
    try {
      res = await getFetch()(`${base}/v1/messages`, {
        method: "POST",
        headers: mergeHeaders({
          "content-type": "application/json",
          "anthropic-version": ANTHROPIC_VERSION,
          "x-api-key": env.apiKey ?? "",
        }, env.headers),
        body: JSON.stringify(body),
        signal: req.abortSignal,
      });
    } catch (error) {
      throw transportError(error, this.id);
    }

    if (!res.ok || !res.body) {
      throw await httpError(res, this.id);
    }

    yield { type: "start", model: req.model };

    const blocks = new Map<number, BlockState>();
    let startUsage: Json | undefined;
    let deltaUsage: Json | undefined;
    let stopReason: string | undefined;

    for await (const message of parseSse(res.body)) {
      if (message.data === "[DONE]") continue;
      let event: Json;
      try {
        event = JSON.parse(message.data);
      } catch {
        continue; // keep-alive or partial frame
      }

      switch (event.type) {
        case "message_start":
          startUsage = event.message?.usage;
          break;

        case "content_block_start": {
          const index = Number(event.index);
          const block = event.content_block ?? {};
          const id = String(index);
          if (block.type === "text") {
            blocks.set(index, { kind: "text", id, argsText: "" });
            yield { type: "text-start", id };
          } else if (block.type === "thinking" || block.type === "redacted_thinking") {
            blocks.set(index, { kind: "reasoning", id, argsText: "" });
            yield { type: "reasoning-start", id };
          } else if (block.type === "tool_use") {
            blocks.set(index, {
              kind: "tool-call",
              id,
              toolCallId: String(block.id),
              toolName: String(block.name),
              argsText: "",
            });
            yield {
              type: "tool-call-start",
              id,
              toolCallId: String(block.id),
              toolName: String(block.name),
            };
          } else {
            blocks.set(index, { kind: "ignored", id, argsText: "" });
          }
          break;
        }

        case "content_block_delta": {
          const index = Number(event.index);
          const state = blocks.get(index);
          if (!state) break;
          const delta = event.delta ?? {};
          if (delta.type === "text_delta" && state.kind === "text") {
            yield { type: "text-delta", id: state.id, delta: String(delta.text ?? "") };
          } else if (delta.type === "thinking_delta" && state.kind === "reasoning") {
            yield { type: "reasoning-delta", id: state.id, delta: String(delta.thinking ?? "") };
          } else if (delta.type === "signature_delta") {
            state.signature = (state.signature ?? "") + String(delta.signature ?? "");
          } else if (delta.type === "input_json_delta" && state.kind === "tool-call") {
            const chunk = String(delta.partial_json ?? "");
            state.argsText += chunk;
            yield { type: "tool-call-delta", id: state.id, argsTextDelta: chunk };
          }
          break;
        }

        case "content_block_stop": {
          const index = Number(event.index);
          const state = blocks.get(index);
          if (!state) break;
          blocks.delete(index);
          if (state.kind === "text") {
            yield { type: "text-end", id: state.id };
          } else if (state.kind === "reasoning") {
            yield { type: "reasoning-end", id: state.id, signature: state.signature };
          } else if (state.kind === "tool-call") {
            let args: unknown;
            try {
              args = parseToolArgs(state.argsText, this.id, state.toolName ?? "unknown");
            } catch (error) {
              yield { type: "error", error: error as AiError };
              return;
            }
            yield {
              type: "tool-call-end",
              id: state.id,
              toolCallId: state.toolCallId!,
              args,
            };
          }
          break;
        }

        case "message_delta":
          stopReason = event.delta?.stop_reason ?? stopReason;
          deltaUsage = event.usage ?? deltaUsage;
          break;

        case "message_stop": {
          const usage = usageFrom(startUsage, deltaUsage);
          yield {
            type: "finish",
            finishReason: mapStopReason(stopReason),
            usage,
            cost: computeCost(usage, env.modelInfo),
            providerMetadata: { stopReason },
          };
          return;
        }

        case "error": {
          const detail = event.error ?? {};
          yield {
            type: "error",
            error: new AiError(
              detail.type === "overloaded_error" ? "E_OVERLOADED" : "E_PROVIDER",
              `anthropic: ${detail.message ?? "stream error"}`,
              { provider: this.id },
            ),
          };
          return;
        }

        default:
          break;
      }
    }

    // Stream ended without message_stop (truncated connection).
    const usage = usageFrom(startUsage, deltaUsage);
    yield {
      type: "finish",
      finishReason: stopReason ? mapStopReason(stopReason) : "error",
      usage,
      cost: computeCost(usage, env.modelInfo),
    };
  }
}

export const anthropic: Provider = new AnthropicProvider();
