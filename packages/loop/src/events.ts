/**
 * Loop hooks and notification events (PLAN.md §6.4).
 *
 * The three waterfall hooks are the seams every higher layer attaches to:
 * compaction and prompt assembly on `loop/pre-step`, permissions on
 * `tool/before`, session recording on `tool/after`.
 */

import type { ChatRequest } from "@cobble/ai";
import type { Context } from "@cobble/kernel";
import type { AnyToolDef, ToolResult } from "./tool.ts";

export interface ToolCall {
  toolCallId: string;
  toolName: string;
  args: unknown;
}

/**
 * Payload for `loop/pre-step`.
 *
 * PLAN.md §6.2 writes this hook as `(req, next)`. It is an object here so a hook
 * also sees which turn/step/session it is acting for — compaction (§8.3) needs
 * the session to rebuild the request, and prompt assembly (§10.1) needs to know
 * it runs on every step. `request` is the plan's `req`.
 */
export interface PreStepPayload {
  request: ChatRequest;
  turnId: string;
  stepIndex: number;
  sessionId?: string;
  /** The loop-scoped context, so a hook can reach services it injected. */
  ctx: Context;
}

/** Payload for `tool/before`. Returning `deny` short-circuits execution. */
export interface ToolBeforePayload {
  call: ToolCall;
  tool: AnyToolDef | undefined;
  /** Plain-language reason; becomes an isError result and the tool never runs. */
  deny?: string;
  turnId: string;
  sessionId?: string;
  /** The session's working directory — what `acceptEdits` is scoped to. */
  cwd: string;
  ctx: Context;
}

/** Payload for `tool/after`. Hooks may rewrite the result before it is recorded. */
export interface ToolAfterPayload {
  call: ToolCall;
  tool: AnyToolDef | undefined;
  result: ToolResult;
  durationMs: number;
  turnId: string;
  sessionId?: string;
  cwd: string;
  ctx: Context;
}

declare module "@cobble/kernel" {
  interface Events {
    /** Middleware over the outgoing request, once per step. */
    "loop/pre-step"(
      payload: PreStepPayload,
      next: (payload?: PreStepPayload) => Promise<PreStepPayload>,
    ): PreStepPayload | Promise<PreStepPayload> | void;

    /** Middleware over one tool call before it executes; the permission seam. */
    "tool/before"(
      payload: ToolBeforePayload,
      next: (payload?: ToolBeforePayload) => Promise<ToolBeforePayload>,
    ): ToolBeforePayload | Promise<ToolBeforePayload> | void;

    /** Middleware over one tool result before it reaches the model. */
    "tool/after"(
      payload: ToolAfterPayload,
      next: (payload?: ToolAfterPayload) => Promise<ToolAfterPayload>,
    ): ToolAfterPayload | Promise<ToolAfterPayload> | void;

    /** Passive notifications for observers that are not in the request path. */
    "loop/turn-start"(turnId: string, sessionId?: string): void;
    "loop/turn-end"(turnId: string, reason: string, sessionId?: string): void;
    "tool/registered"(name: string): void;
  }
}

export const HOOK_PRE_STEP = "loop/pre-step";
export const HOOK_TOOL_BEFORE = "tool/before";
export const HOOK_TOOL_AFTER = "tool/after";
