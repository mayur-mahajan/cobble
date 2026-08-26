/**
 * Provider-agnostic wire types (PLAN.md §5.1).
 *
 * Every provider maps its own dialect onto these; nothing above `@cobble/ai`
 * ever sees a provider-shaped payload.
 */

/** A JSON Schema object as emitted by `z.toJSONSchema()`. */
export type JsonSchema = Record<string, unknown>;

export interface ModelRef {
  provider: string;
  model: string;
}

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: string; data: string }
  | { type: "reasoning"; text: string; signature?: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; args: unknown }
  | {
    type: "tool-result";
    toolCallId: string;
    toolName: string;
    content: Array<
      { type: "text"; text: string } | { type: "image"; mediaType: string; data: string }
    >;
    isError?: boolean;
  };

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: ContentPart[];
  /** Namespaced provider side-channel, e.g. `{ anthropic: { cacheControl: … } }`. */
  providerOptions?: Record<string, Record<string, unknown>>;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export type ReasoningEffort = "off" | "low" | "medium" | "high";

export interface ChatRequest {
  model: ModelRef;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  toolChoice?: "auto" | "none" | "required" | { name: string };
  maxOutputTokens?: number;
  temperature?: number;
  reasoning?: { effort: ReasoningEffort };
  abortSignal?: AbortSignal;
  providerOptions?: Record<string, Record<string, unknown>>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

/** USD. */
export interface Cost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  /** True when the model has no pricing entry, so `total` is a floor of 0. */
  costUnknown?: boolean;
}

export type FinishReason =
  | "stop"
  | "length"
  | "tool-calls"
  | "content-filter"
  | "aborted"
  | "error";

export type StreamEvent =
  | { type: "start"; model: ModelRef }
  | { type: "text-start"; id: string }
  | { type: "text-delta"; id: string; delta: string }
  | { type: "text-end"; id: string }
  | { type: "reasoning-start"; id: string }
  | { type: "reasoning-delta"; id: string; delta: string }
  | { type: "reasoning-end"; id: string; signature?: string }
  | { type: "tool-call-start"; id: string; toolCallId: string; toolName: string }
  | { type: "tool-call-delta"; id: string; argsTextDelta: string }
  | { type: "tool-call-end"; id: string; toolCallId: string; args: unknown }
  | {
    type: "finish";
    finishReason: FinishReason;
    usage: Usage;
    cost: Cost;
    providerMetadata?: Record<string, unknown>;
  }
  | { type: "error"; error: AiError };

export interface ChatResponse {
  message: ChatMessage;
  finishReason: FinishReason;
  usage: Usage;
  cost: Cost;
}

export interface ProviderEnv {
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  /**
   * Catalog entry for the requested model, filled in by `LlmClient` at call
   * time. Providers read it for pricing and for the model's reasoning dialect,
   * which keeps them free of any catalog dependency.
   */
  modelInfo?: ModelInfo;
}

export interface Provider {
  readonly id: string;
  models(): Promise<ModelInfo[]>;
  stream(req: ChatRequest, env: ProviderEnv): AsyncGenerator<StreamEvent>;
}

/**
 * How a provider expresses "think harder".
 * - `adaptive`  — Claude 4.6+ : `thinking:{type:"adaptive"}` + `output_config.effort`
 * - `budget`    — pre-4.6 Claude / Gemini : an explicit token budget
 * - `effort`    — OpenAI Responses : `reasoning:{effort}`
 * - `none`      — model has no reasoning control
 */
export type ThinkingStyle = "adaptive" | "budget" | "effort" | "none";

export interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number;
  cacheWritePerMTok?: number;
}

export interface ModelInfo {
  ref: ModelRef;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  /** USD per million tokens. Absent ⇒ cost reported as 0 with `costUnknown`. */
  pricing?: ModelPricing;
  supports: {
    tools: boolean;
    images: boolean;
    reasoning: boolean;
    promptCaching: boolean;
  };
  /** Reasoning dialect for this specific model (providers differ across generations). */
  thinkingStyle?: ThinkingStyle;
}

export type AiErrorCode =
  | "E_AUTH"
  | "E_RATE_LIMIT"
  | "E_OVERLOADED"
  | "E_CONTEXT_LENGTH"
  | "E_BAD_REQUEST"
  | "E_NETWORK"
  | "E_ABORTED"
  | "E_PROVIDER"
  | "E_BAD_TOOL_JSON";

export class AiError extends Error {
  override readonly name = "AiError";
  readonly code: AiErrorCode;
  readonly provider?: string;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(
    code: AiErrorCode,
    message: string,
    options: {
      cause?: unknown;
      provider?: string;
      status?: number;
      retryAfterMs?: number;
    } = {},
  ) {
    super(message, { cause: options.cause });
    this.code = code;
    this.provider = options.provider;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
  }

  /** Retryable before any content has been emitted (PLAN.md §5.3). */
  get retryable(): boolean {
    return this.code === "E_RATE_LIMIT" || this.code === "E_OVERLOADED" ||
      this.code === "E_NETWORK";
  }

  toJSON(): { code: AiErrorCode; message: string; provider?: string; status?: number } {
    return {
      code: this.code,
      message: this.message,
      provider: this.provider,
      status: this.status,
    };
  }
}

export const ZERO_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};

export const ZERO_COST: Cost = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  total: 0,
};
