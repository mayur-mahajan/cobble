/**
 * Tools (PLAN.md §6.1).
 *
 * `AskRequest`/`AskAnswer` are declared here rather than in `@cobble/core`
 * because `ToolContext.ask` references them and loop cannot import core; core
 * implements the service behind them and re-exports the types (§6.1 note).
 */

import { z } from "zod";
import type { Context, Disposer } from "@cobble/kernel";
import type { JsonSchema } from "@cobble/ai";

export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

/**
 * A tool of unknown parameter type. Registries and the loop hold heterogeneous
 * tools, so the parameter type is erased at those boundaries; `defineTool` keeps
 * it precise where it matters (inside the tool's own module).
 */
// deno-lint-ignore no-explicit-any
export type AnyToolDef = ToolDef<any>;

export interface AskQuestion {
  id: string;
  question: string;
  /** Chip label, ≤ 12 chars. */
  header?: string;
  kind: "select" | "multiselect" | "text" | "confirm";
  /** 2–6 options for the select kinds. */
  options?: Array<{ label: string; description?: string }>;
  /** Renders an "Other…" free-text entry. */
  allowOther?: boolean;
}

export interface AskRequest {
  questions: AskQuestion[];
}

export interface AskAnswer {
  answers: Record<string, { selected?: string[]; text?: string }>;
  /**
   * The person ended the turn instead of answering. The tool must not format
   * this into a reply — a cancelled question has no answer to send.
   */
  cancelled?: boolean;
}

export interface ToolProgress {
  text?: string;
  data?: unknown;
}

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: string; data: string };

export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
  /** Structured detail for UI rendering (diffs, tables); never sent to the model. */
  detail?: unknown;
}

export interface ToolContext {
  toolCallId: string;
  signal: AbortSignal;
  cwd: string;
  onProgress(update: ToolProgress): void;
  /** Structured question to the human; core wires this to the UI. */
  ask(req: AskRequest): Promise<AskAnswer>;
  /** The loop-scoped kernel context — tools reach injected services through it. */
  ctx: Context;
  /** Session this call belongs to, when the loop is session-bound. */
  sessionId?: string;
  /**
   * The turn this call belongs to. Tools that install turn-scoped behaviour —
   * a skill's `allowed-tools` allowlist (§9.3) — key off it.
   */
  turnId: string;
}

export interface ToolDef<P = unknown> {
  /** `^[a-z][a-z0-9_]*$` */
  name: string;
  /** Model-facing. */
  description: string;
  /** Human-facing ("Read file"). */
  label?: string;
  parameters: z.ZodType<P>;
  /**
   * Wire schema override. MCP tools pass their server's published JSON Schema
   * through verbatim rather than deriving one from `parameters` (§8.6).
   */
  inputSchema?: JsonSchema;
  /** Permission fast-path: read-only tools are auto-allowed in every mode. */
  readOnly?: boolean;
  concurrency?: "parallel" | "sequential";
  /** One-line human summary of a call, for collapsed UI cards. */
  summarize?: (args: P) => string;
  /**
   * Canonical specifier for permission rules — the shell command line, the
   * *resolved absolute* path, the URL host (§7.3). Receives the session cwd so
   * a relative path argument still yields an absolute, matchable specifier.
   */
  specifier?: (args: P, cwd: string) => string | undefined;
  execute(args: P, tctx: ToolContext): Promise<ToolResult>;
}

/** Identity function that validates the definition eagerly. */
export function defineTool<P>(def: ToolDef<P>): ToolDef<P> {
  if (!TOOL_NAME_PATTERN.test(def.name)) {
    throw new LoopError(
      "E_BAD_TOOL_NAME",
      `tool name "${def.name}" must match ${TOOL_NAME_PATTERN}`,
    );
  }
  if (!def.description.trim()) {
    throw new LoopError("E_BAD_TOOL", `tool "${def.name}" needs a description`);
  }
  // Fail at definition time rather than at the first model request.
  toJsonSchema(def);
  return def;
}

/** Convenience helpers for building results. */
export const text = (value: string): ToolResult => ({ content: [{ type: "text", text: value }] });
export const errorResult = (message: string, detail?: unknown): ToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
  detail,
});

const schemaCache = new WeakMap<AnyToolDef, JsonSchema>();

/**
 * Wire schema for a tool: `z.toJSONSchema` post-processed so the top level is
 * always an object with `additionalProperties: false` (§6.1).
 */
export function toJsonSchema(def: AnyToolDef): JsonSchema {
  const cached = schemaCache.get(def);
  if (cached) return cached;

  let schema: JsonSchema;
  if (def.inputSchema) {
    schema = { ...def.inputSchema };
  } else {
    try {
      schema = z.toJSONSchema(def.parameters, { io: "input" }) as JsonSchema;
    } catch (error) {
      throw new LoopError(
        "E_BAD_TOOL_SCHEMA",
        `tool "${def.name}" has a schema that cannot be serialised to JSON Schema`,
        { cause: error },
      );
    }
  }

  if (schema.type !== "object") {
    schema = { ...schema, type: "object", properties: schema.properties ?? {} };
  }
  if (!schema.properties) schema.properties = {};
  schema.additionalProperties = false;
  delete schema.$schema;

  schemaCache.set(def, schema);
  return schema;
}

export interface ToolRegistry {
  /** Registration is a tracked effect; unloading the plugin removes the tool. */
  register(tool: AnyToolDef): Disposer;
  get(name: string): AnyToolDef | undefined;
  list(filter?: { names?: string[] }): AnyToolDef[];
}

export class LoopError extends Error {
  override readonly name = "LoopError";
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}
