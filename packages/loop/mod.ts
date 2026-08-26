/**
 * @module @cobble/loop
 *
 * The minimal agent loop: tools in, model out, feedback cycle until done. Knows
 * nothing about files, sessions, permissions, or UI — those attach through the
 * `loop/pre-step`, `tool/before`, and `tool/after` waterfall hooks (PLAN.md §6).
 */

export {
  type AnyToolDef,
  type AskAnswer,
  type AskQuestion,
  type AskRequest,
  defineTool,
  errorResult,
  LoopError,
  text,
  toJsonSchema,
  TOOL_NAME_PATTERN,
  type ToolContent,
  type ToolContext,
  type ToolDef,
  type ToolProgress,
  type ToolRegistry,
  type ToolResult,
} from "./src/tool.ts";

export {
  DEFAULT_MAX_STEPS,
  type LoopEvent,
  type LoopOptions,
  runTurn,
  type TurnEndReason,
  type TurnStream,
} from "./src/loop.ts";

export { type AgentBase, AgentHandle, type AgentHandleOptions } from "./src/agent.ts";

export {
  HOOK_PRE_STEP,
  HOOK_TOOL_AFTER,
  HOOK_TOOL_BEFORE,
  type PreStepPayload,
  type ToolAfterPayload,
  type ToolBeforePayload,
  type ToolCall,
} from "./src/events.ts";

export { loopPlugin, type LoopService, registerTool, registerTools } from "./src/plugin.ts";

export const NAME = "@cobble/loop";
export const VERSION = "0.1.0";
