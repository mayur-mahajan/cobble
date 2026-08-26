/**
 * @module @cobble/ai/testing
 *
 * `MockProvider` — scripted responses for every higher layer's tests
 * (PLAN.md §5.7). Records the requests it received so tests can assert on
 * request shape without a network.
 */

import { computeCost } from "./src/catalog.ts";
import {
  AiError,
  type ChatRequest,
  type Cost,
  type FinishReason,
  type ModelInfo,
  type Provider,
  type ProviderEnv,
  type StreamEvent,
  type Usage,
  ZERO_COST,
} from "./src/types.ts";

export interface ScriptedText {
  kind: "text";
  text: string;
  /** Split into this many deltas (default: one delta per word). */
  chunks?: number;
}

export interface ScriptedReasoning {
  kind: "reasoning";
  text: string;
  signature?: string;
}

export interface ScriptedToolCall {
  kind: "tool-call";
  toolName: string;
  args: unknown;
  toolCallId?: string;
}

export interface ScriptedError {
  kind: "error";
  error: AiError;
}

/** Fail the HTTP request itself (exercises the client's retry policy). */
export interface ScriptedThrow {
  kind: "throw";
  error: AiError;
}

export type ScriptedPart =
  | ScriptedText
  | ScriptedReasoning
  | ScriptedToolCall
  | ScriptedError
  | ScriptedThrow;

export interface ScriptedStep {
  parts: ScriptedPart[];
  finishReason?: FinishReason;
  usage?: Partial<Usage>;
  cost?: Cost;
  /** Delay before the step's first event, to exercise concurrency assertions. */
  delayMs?: number;
}

const DEFAULT_USAGE: Usage = {
  inputTokens: 10,
  outputTokens: 5,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};

function chunkText(text: string, chunks?: number): string[] {
  if (chunks && chunks > 0) {
    const size = Math.ceil(text.length / chunks);
    const out: string[] = [];
    for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
    return out.length > 0 ? out : [""];
  }
  const words = text.split(/(\s+)/).filter((w) => w !== "");
  return words.length > 0 ? words : [text];
}

/**
 * A `Provider` that replays a script. Each `stream()` call consumes the next
 * step; when the script runs out, the last step repeats.
 */
export class MockProvider implements Provider {
  readonly id: string;
  /** Every request this provider received, in order. */
  readonly requests: ChatRequest[] = [];
  /** How many times `stream()` was entered (retries included). */
  attempts = 0;

  private steps: ScriptedStep[];
  private index = 0;
  private readonly catalogModels: ModelInfo[];

  constructor(steps: ScriptedStep[] = [], options: { id?: string; models?: ModelInfo[] } = {}) {
    this.steps = steps;
    this.id = options.id ?? "mock";
    this.catalogModels = options.models ?? [];
  }

  /** Replace the script mid-test (e.g. after asserting the first turn). */
  script(steps: ScriptedStep[]): void {
    this.steps = steps;
    this.index = 0;
  }

  models(): Promise<ModelInfo[]> {
    return Promise.resolve(this.catalogModels);
  }

  private nextStep(): ScriptedStep {
    if (this.steps.length === 0) return { parts: [{ kind: "text", text: "ok" }] };
    const step = this.steps[Math.min(this.index, this.steps.length - 1)]!;
    this.index++;
    return step;
  }

  async *stream(req: ChatRequest, env: ProviderEnv): AsyncGenerator<StreamEvent> {
    this.attempts++;
    this.requests.push(structuredCloneRequest(req));
    const step = this.nextStep();

    const preflight = step.parts.find((p): p is ScriptedThrow => p.kind === "throw");
    if (preflight) throw preflight.error;

    if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
    if (req.abortSignal?.aborted) {
      throw new AiError("E_ABORTED", "mock: aborted before start");
    }

    yield { type: "start", model: req.model };

    let blockSeq = 0;
    let sawToolCall = false;

    for (const part of step.parts) {
      if (req.abortSignal?.aborted) {
        throw new AiError("E_ABORTED", "mock: aborted mid-stream");
      }

      switch (part.kind) {
        case "text": {
          const id = String(blockSeq++);
          yield { type: "text-start", id };
          for (const chunk of chunkText(part.text, part.chunks)) {
            yield { type: "text-delta", id, delta: chunk };
          }
          yield { type: "text-end", id };
          break;
        }
        case "reasoning": {
          const id = String(blockSeq++);
          yield { type: "reasoning-start", id };
          for (const chunk of chunkText(part.text)) {
            yield { type: "reasoning-delta", id, delta: chunk };
          }
          yield { type: "reasoning-end", id, signature: part.signature };
          break;
        }
        case "tool-call": {
          sawToolCall = true;
          const id = String(blockSeq++);
          const toolCallId = part.toolCallId ?? `call_${id}_${part.toolName}`;
          yield { type: "tool-call-start", id, toolCallId, toolName: part.toolName };
          yield {
            type: "tool-call-delta",
            id,
            argsTextDelta: JSON.stringify(part.args ?? {}),
          };
          yield { type: "tool-call-end", id, toolCallId, args: part.args ?? {} };
          break;
        }
        case "error":
          yield { type: "error", error: part.error };
          return;
        case "throw":
          break; // handled as preflight above
      }
    }

    const usage: Usage = { ...DEFAULT_USAGE, ...step.usage };
    yield {
      type: "finish",
      finishReason: step.finishReason ?? (sawToolCall ? "tool-calls" : "stop"),
      usage,
      // Priced from the catalogue exactly as a real provider does, so a test
      // that follows a cost through the app exercises the real path. A step may
      // still pin an exact figure.
      cost: step.cost ?? computeCost(usage, env.modelInfo),
    };
  }
}

/** Snapshot a request so later mutation by the caller can't rewrite history. */
function structuredCloneRequest(req: ChatRequest): ChatRequest {
  const { abortSignal: _abortSignal, ...rest } = req;
  return JSON.parse(JSON.stringify(rest)) as ChatRequest;
}

/** Minimal catalog entry so mock models have pricing in tests. */
export function mockModelInfo(
  model = "mock-model",
  overrides: Partial<ModelInfo> = {},
): ModelInfo {
  return {
    ref: { provider: "mock", model },
    displayName: model,
    contextWindow: 100_000,
    maxOutputTokens: 8_000,
    pricing: { inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25 },
    supports: { tools: true, images: true, reasoning: true, promptCaching: true },
    thinkingStyle: "none",
    ...overrides,
  };
}

/** Catalog YAML for a `mock` provider, for tests that need pricing. */
export const MOCK_CATALOG_YAML = `version: 1
providers:
  mock:
    displayName: Mock
    models:
      - model: mock-model
        displayName: Mock Model
        contextWindow: 100000
        maxOutputTokens: 8000
        thinkingStyle: none
        pricing:
          inputPerMTok: 1
          outputPerMTok: 2
          cacheReadPerMTok: 0.1
          cacheWritePerMTok: 1.25
        supports: { tools: true, images: true, reasoning: true, promptCaching: true }
`;
