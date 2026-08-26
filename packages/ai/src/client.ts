/**
 * LlmClient (PLAN.md §5.3).
 *
 * Resolves a `ModelRef` to a registered provider, retries transient failures
 * *before any content has been emitted*, and wraps every attempt in an OTel
 * span. Usable as a plain library — the kernel plugin in `plugin.ts` merely
 * publishes an instance as `ctx.llm`.
 */

import {
  AiError,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type ContentPart,
  type Cost,
  type FinishReason,
  type ModelRef,
  type Provider,
  type ProviderEnv,
  type StreamEvent,
  type Usage,
  ZERO_COST,
  ZERO_USAGE,
} from "./types.ts";
import { Catalog } from "./catalog.ts";
import { startChatSpan } from "./otel.ts";

export type Disposer = () => void;

const MAX_ATTEMPTS = 4;
const BACKOFF_MS = [1000, 2000, 4000, 8000];

export interface LlmClientOptions {
  catalog?: Catalog;
  /** Injectable sleep so retry tests can run on fake timers. */
  sleep?: (ms: number) => Promise<void>;
}

interface Registration {
  provider: Provider;
  env: ProviderEnv;
}

export class LlmClient {
  readonly catalog: Catalog;
  private readonly providers = new Map<string, Registration>();
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: LlmClientOptions = {}) {
    this.catalog = options.catalog ?? Catalog.fromYaml("version: 1\nproviders: {}\n");
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  registerProvider(provider: Provider, env: ProviderEnv = {}): Disposer {
    this.providers.set(provider.id, { provider, env });
    return () => {
      if (this.providers.get(provider.id)?.provider === provider) {
        this.providers.delete(provider.id);
      }
    };
  }

  hasProvider(id: string): boolean {
    return this.providers.has(id);
  }

  listProviders(): string[] {
    return [...this.providers.keys()];
  }

  private resolve(ref: ModelRef): Registration {
    const registration = this.providers.get(ref.provider);
    if (!registration) {
      throw new AiError(
        "E_BAD_REQUEST",
        `no provider registered for "${ref.provider}" (have: ${
          this.listProviders().join(", ") || "none"
        })`,
      );
    }
    return registration;
  }

  /**
   * Stream a chat completion. Retries only while nothing has been emitted —
   * once the model has produced content, a failure is surfaced as an `error`
   * event so the caller keeps the partial turn.
   */
  async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const { provider, env } = this.resolve(req.model);
    const modelInfo = this.catalog.get(req.model);
    const callEnv: ProviderEnv = { ...env, modelInfo };

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const span = startChatSpan(req.model, attempt);
      /** Content already delivered to the caller — past the point of no retry. */
      let contentEmitted = false;
      let retryable: AiError | undefined;

      try {
        for await (const event of provider.stream(req, callEnv)) {
          if (event.type === "finish") {
            span.record({ usage: event.usage, cost: event.cost, finishReason: event.finishReason });
          }
          // A stream error before any content is indistinguishable from a failed
          // request, so the retry policy still applies.
          if (event.type === "error" && !contentEmitted && event.error.retryable) {
            retryable = event.error;
            break;
          }
          if (event.type !== "start") contentEmitted = true;
          yield event;
        }
        span.end();
      } catch (error) {
        const aiError = error instanceof AiError
          ? error
          : new AiError("E_PROVIDER", String(error), { cause: error });
        span.fail(aiError);

        if (aiError.code === "E_ABORTED") throw aiError;
        if (contentEmitted || !aiError.retryable) throw aiError;
        retryable = aiError;
      }

      if (!retryable) return;
      if (attempt === MAX_ATTEMPTS - 1) throw retryable;

      await this.sleep(backoffFor(attempt, retryable.retryAfterMs));
      if (req.abortSignal?.aborted) {
        throw new AiError("E_ABORTED", "request aborted during retry backoff");
      }
    }
  }

  /** Collect a stream into one response message. */
  async complete(req: ChatRequest): Promise<ChatResponse> {
    const accumulator = new MessageAccumulator();
    let finishReason: FinishReason = "stop";
    let usage: Usage = ZERO_USAGE;
    let cost: Cost = ZERO_COST;

    for await (const event of this.stream(req)) {
      accumulator.push(event);
      if (event.type === "finish") {
        finishReason = event.finishReason;
        usage = event.usage;
        cost = event.cost;
      }
      if (event.type === "error") throw event.error;
    }

    return { message: accumulator.message(), finishReason, usage, cost };
  }
}

function backoffFor(attempt: number, retryAfterMs?: number): number {
  const base = BACKOFF_MS[attempt] ?? BACKOFF_MS[BACKOFF_MS.length - 1]!;
  const jitter = base * 0.25 * Math.random();
  return Math.max(retryAfterMs ?? 0, base + jitter);
}

/**
 * Rebuild an assistant `ChatMessage` from a stream. Shared by `complete()` and
 * by the loop, which needs the same reconstruction to append to history.
 */
export class MessageAccumulator {
  private readonly parts: ContentPart[] = [];
  private readonly text = new Map<string, string>();
  private readonly reasoning = new Map<string, string>();
  private readonly order: Array<{ kind: "text" | "reasoning" | "tool"; id: string }> = [];
  private readonly tools = new Map<
    string,
    { toolCallId: string; toolName: string; args: unknown }
  >();

  push(event: StreamEvent): void {
    switch (event.type) {
      case "text-start":
        this.text.set(event.id, "");
        this.order.push({ kind: "text", id: event.id });
        break;
      case "text-delta":
        this.text.set(event.id, (this.text.get(event.id) ?? "") + event.delta);
        break;
      case "reasoning-start":
        this.reasoning.set(event.id, "");
        this.order.push({ kind: "reasoning", id: event.id });
        break;
      case "reasoning-delta":
        this.reasoning.set(event.id, (this.reasoning.get(event.id) ?? "") + event.delta);
        break;
      case "reasoning-end":
        if (event.signature) this.signatures.set(event.id, event.signature);
        break;
      case "tool-call-start":
        this.order.push({ kind: "tool", id: event.id });
        this.tools.set(event.id, {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: {},
        });
        break;
      case "tool-call-end": {
        const call = this.tools.get(event.id);
        if (call) {
          call.args = event.args;
          // The id is corrected here, not just the arguments: a provider that
          // streams the call before the server names it starts the block with a
          // placeholder, and the message must carry what the server actually
          // called it or the next request refers to a call it never made.
          call.toolCallId = event.toolCallId;
        } else {
          this.order.push({ kind: "tool", id: event.id });
          this.tools.set(event.id, {
            toolCallId: event.toolCallId,
            toolName: "unknown",
            args: event.args,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  private readonly signatures = new Map<string, string>();

  /** Tool calls in stream order — the loop executes them in this order. */
  toolCalls(): Array<{ toolCallId: string; toolName: string; args: unknown }> {
    return this.order
      .filter((o) => o.kind === "tool")
      .map((o) => this.tools.get(o.id))
      .filter((c): c is { toolCallId: string; toolName: string; args: unknown } => !!c);
  }

  hasContent(): boolean {
    return this.order.length > 0;
  }

  message(): ChatMessage {
    const content: ContentPart[] = [...this.parts];
    for (const entry of this.order) {
      if (entry.kind === "text") {
        const text = this.text.get(entry.id) ?? "";
        if (text !== "") content.push({ type: "text", text });
      } else if (entry.kind === "reasoning") {
        const text = this.reasoning.get(entry.id) ?? "";
        const signature = this.signatures.get(entry.id);
        if (text !== "" || signature) {
          content.push({ type: "reasoning", text, signature });
        }
      } else {
        const call = this.tools.get(entry.id);
        if (call) {
          content.push({
            type: "tool-call",
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            args: call.args,
          });
        }
      }
    }
    return { role: "assistant", content };
  }
}
