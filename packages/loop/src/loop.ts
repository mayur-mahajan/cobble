/**
 * The agent loop (PLAN.md §6.2).
 *
 * A **turn** opens on user input and closes when the model finishes without tool
 * calls (or is aborted/errored). A **step** is one model request plus execution
 * of the tool calls it produced. This module knows nothing about files,
 * sessions, permissions, or UI — those attach through the three waterfall hooks.
 */

import { ulid } from "@std/ulid";
import type { Context } from "@cobble/kernel";
import {
  type ChatMessage,
  type ChatRequest,
  type ContentPart,
  type Cost,
  MessageAccumulator,
  type ModelRef,
  type StreamEvent,
  type Usage,
  ZERO_COST,
  ZERO_USAGE,
} from "@cobble/ai";
import {
  type AnyToolDef,
  type AskAnswer,
  type AskRequest,
  errorResult,
  LoopError,
  toJsonSchema,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";
import {
  HOOK_PRE_STEP,
  HOOK_TOOL_AFTER,
  HOOK_TOOL_BEFORE,
  type PreStepPayload,
  type ToolAfterPayload,
  type ToolBeforePayload,
  type ToolCall,
} from "./events.ts";

export const DEFAULT_MAX_STEPS = 100;

export interface LoopOptions {
  model: ModelRef;
  systemPrompt: string;
  /** Prior history, already projected. */
  messages: ChatMessage[];
  tools: AnyToolDef[];
  maxSteps?: number;
  reasoning?: ChatRequest["reasoning"];
  signal: AbortSignal;
  cwd: string;
  sessionId?: string;
  /** Wired by core's AskService; defaults to rejecting (no human present). */
  ask?: (req: AskRequest) => Promise<AskAnswer>;
}

export type TurnEndReason = "completed" | "aborted" | "error" | "max-steps";

export type LoopEvent =
  | { type: "turn-start"; turnId: string }
  | { type: "step-start"; stepId: string; index: number }
  | { type: "model"; event: StreamEvent }
  | { type: "tool-start"; toolCallId: string; toolName: string; args: unknown }
  | { type: "tool-progress"; toolCallId: string; update: { text?: string; data?: unknown } }
  | { type: "tool-end"; toolCallId: string; result: ToolResult; durationMs: number }
  | { type: "step-end"; stepId: string; usage: Usage; cost: Cost }
  | { type: "messages"; appended: ChatMessage[] }
  | { type: "turn-end"; reason: TurnEndReason; error?: unknown };

/** The generator `runTurn` returns, with mid-turn steering attached (§6.2.8). */
export interface TurnStream extends AsyncGenerator<LoopEvent, void, undefined> {
  /** Inject a user message immediately after the current step's tool results. */
  steer(parts: ContentPart[]): void;
  readonly turnId: string;
}

/** Minimal async queue so concurrent tool execution can still yield in order. */
class Channel<T> {
  private readonly queue: T[] = [];
  private waiting: (() => void) | undefined;
  private closed = false;

  push(value: T): void {
    if (this.closed) return;
    this.queue.push(value);
    this.waiting?.();
  }

  close(): void {
    this.closed = true;
    this.waiting?.();
  }

  async *drain(): AsyncGenerator<T> {
    for (;;) {
      while (this.queue.length > 0) yield this.queue.shift()!;
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.waiting = resolve;
      });
      this.waiting = undefined;
    }
  }
}

function defaultAsk(): Promise<AskAnswer> {
  return Promise.reject(
    new LoopError("E_NO_ASK_SERVICE", "no ask service is wired for this loop"),
  );
}

function isAbort(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (typeof error === "object" && error !== null && "code" in error) {
    return (error as { code: unknown }).code === "E_ABORTED";
  }
  return false;
}

/**
 * Validate and execute one call. Any throw becomes an isError result so the
 * model can recover on the next step (§6.1).
 */
async function executeCall(
  call: ToolCall,
  tool: AnyToolDef | undefined,
  tctx: ToolContext,
): Promise<ToolResult> {
  if (!tool) {
    return errorResult(
      `No tool named "${call.toolName}" is available. Use one of the listed tools.`,
    );
  }

  const parsed = tool.parameters.safeParse(call.args);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return errorResult(`Invalid arguments for ${tool.name} — ${detail}`, {
      issues: parsed.error.issues,
    });
  }

  try {
    return await tool.execute(parsed.data as never, tctx);
  } catch (error) {
    if (isAbort(error)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return errorResult(`${tool.name} failed: ${message}`);
  }
}

function toolResultPart(call: ToolCall, result: ToolResult): ContentPart {
  return {
    type: "tool-result",
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    content: result.content,
    isError: result.isError,
  };
}

/** Run one turn: model → tools → model, until the model owes no more work. */
export function runTurn(ctx: Context, opts: LoopOptions): TurnStream {
  const turnId = ulid();
  const steerQueue: ContentPart[][] = [];
  const generator = run(ctx, opts, turnId, steerQueue) as TurnStream;

  Object.defineProperty(generator, "turnId", { value: turnId, enumerable: true });
  generator.steer = (parts: ContentPart[]) => {
    if (parts.length > 0) steerQueue.push(parts);
  };
  return generator;
}

async function* run(
  ctx: Context,
  opts: LoopOptions,
  turnId: string,
  steerQueue: ContentPart[][],
): AsyncGenerator<LoopEvent, void, undefined> {
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const messages: ChatMessage[] = [...opts.messages];
  const toolsByName = new Map(opts.tools.map((t) => [t.name, t]));
  const ask = opts.ask ?? defaultAsk;

  yield { type: "turn-start", turnId };
  ctx.emit("loop/turn-start", turnId, opts.sessionId);

  let reason: TurnEndReason = "completed";
  let failure: unknown;

  try {
    for (let index = 0; index < maxSteps; index++) {
      if (opts.signal.aborted) {
        reason = "aborted";
        break;
      }

      const stepId = ulid();
      yield { type: "step-start", stepId, index };

      const baseRequest: ChatRequest = {
        model: opts.model,
        messages: [
          { role: "system", content: [{ type: "text", text: opts.systemPrompt }] },
          ...messages,
        ],
        tools: opts.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: toJsonSchema(tool),
        })),
        reasoning: opts.reasoning,
        abortSignal: opts.signal,
      };

      const prepared = await ctx.waterfall<PreStepPayload>(HOOK_PRE_STEP, {
        request: baseRequest,
        turnId,
        stepIndex: index,
        sessionId: opts.sessionId,
        ctx,
      });

      const accumulator = new MessageAccumulator();
      let usage: Usage = ZERO_USAGE;
      let cost: Cost = ZERO_COST;
      let streamError: unknown;

      for await (const event of ctx.llm.stream(prepared.request)) {
        accumulator.push(event);
        yield { type: "model", event };
        if (event.type === "finish") {
          usage = event.usage;
          cost = event.cost;
        }
        if (event.type === "error") {
          streamError = event.error;
          break;
        }
      }

      const assistant = accumulator.message();
      const calls = accumulator.toolCalls();

      if (streamError) {
        if (accumulator.hasContent()) {
          messages.push(assistant);
          yield { type: "messages", appended: [assistant] };
        }
        yield { type: "step-end", stepId, usage, cost };
        failure = streamError;
        reason = isAbort(streamError) ? "aborted" : "error";
        break;
      }

      // No tool calls: the model is done with this turn.
      if (calls.length === 0) {
        messages.push(assistant);
        yield { type: "messages", appended: [assistant] };
        yield { type: "step-end", stepId, usage, cost };
        reason = "completed";
        break;
      }

      messages.push(assistant);
      yield { type: "messages", appended: [assistant] };

      const results = new Map<string, ToolResult>();
      const channel = new Channel<LoopEvent>();
      const toolAbort = new AbortController();
      const onAbort = () => toolAbort.abort(opts.signal.reason);
      opts.signal.addEventListener("abort", onAbort, { once: true });

      const runOne = async (call: ToolCall): Promise<void> => {
        const tool = toolsByName.get(call.toolName);
        const started = performance.now();

        // Announced *before* the gate, not after it. `tool/before` can park for
        // minutes waiting on a human, and a UI that hears nothing until the
        // answer arrives cannot show the person what they are approving.
        channel.push({
          type: "tool-start",
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          args: call.args,
        });

        const gate = await ctx.waterfall<ToolBeforePayload>(HOOK_TOOL_BEFORE, {
          call,
          tool,
          turnId,
          sessionId: opts.sessionId,
          cwd: opts.cwd,
          ctx,
        });

        let result: ToolResult;
        if (gate.deny !== undefined) {
          result = errorResult(gate.deny);
        } else {
          const tctx: ToolContext = {
            toolCallId: call.toolCallId,
            signal: toolAbort.signal,
            cwd: opts.cwd,
            sessionId: opts.sessionId,
            turnId,
            ctx,
            ask,
            onProgress: (update) =>
              channel.push({ type: "tool-progress", toolCallId: call.toolCallId, update }),
          };
          result = await executeCall(gate.call, tool, tctx);
        }

        const durationMs = performance.now() - started;
        const after = await ctx.waterfall<ToolAfterPayload>(HOOK_TOOL_AFTER, {
          call: gate.call,
          tool,
          result,
          durationMs,
          turnId,
          sessionId: opts.sessionId,
          cwd: opts.cwd,
          ctx,
        });

        results.set(call.toolCallId, after.result);
        channel.push({
          type: "tool-end",
          toolCallId: call.toolCallId,
          result: after.result,
          durationMs,
        });
      };

      const parallel = calls.filter((c) =>
        (toolsByName.get(c.toolName)?.concurrency ?? "parallel") === "parallel"
      );
      const sequential = calls.filter((c) =>
        toolsByName.get(c.toolName)?.concurrency === "sequential"
      );

      let executionError: unknown;
      const work = (async () => {
        const settled = await Promise.allSettled(parallel.map(runOne));
        for (const outcome of settled) {
          if (outcome.status === "rejected" && !executionError) executionError = outcome.reason;
        }
        for (const call of sequential) {
          try {
            await runOne(call);
          } catch (error) {
            if (!executionError) executionError = error;
          }
        }
      })().finally(() => channel.close());

      for await (const event of channel.drain()) yield event;
      await work;
      opts.signal.removeEventListener("abort", onAbort);

      if (executionError && isAbort(executionError)) {
        yield { type: "step-end", stepId, usage, cost };
        reason = "aborted";
        break;
      }

      // One tool message carrying every result, in call order (§6.2.6).
      const toolMessage: ChatMessage = {
        role: "tool",
        content: calls.map((call) =>
          toolResultPart(
            call,
            results.get(call.toolCallId) ??
              errorResult(`${call.toolName} produced no result`),
          )
        ),
      };
      const appended: ChatMessage[] = [toolMessage];
      messages.push(toolMessage);

      // Steered content lands immediately after the tool results, same turn.
      while (steerQueue.length > 0) {
        const parts = steerQueue.shift()!;
        const steered: ChatMessage = { role: "user", content: parts };
        messages.push(steered);
        appended.push(steered);
      }

      yield { type: "messages", appended };
      yield { type: "step-end", stepId, usage, cost };

      if (opts.signal.aborted) {
        reason = "aborted";
        break;
      }
      if (index === maxSteps - 1) {
        reason = "max-steps";
        failure = new LoopError(
          "E_MAX_STEPS",
          `turn stopped after ${maxSteps} steps without completing`,
        );
      }
    }
  } catch (error) {
    if (isAbort(error)) {
      reason = "aborted";
    } else {
      reason = "error";
      failure = error;
    }
  }

  yield { type: "turn-end", reason, error: failure };
  ctx.emit("loop/turn-end", turnId, reason, opts.sessionId);
}
