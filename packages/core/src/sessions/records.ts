/**
 * Session JSONL record format (PLAN.md §7.2).
 *
 * One JSON object per line, append-only, never rewritten. `id`/`parentId` form a
 * tree inside one file — branching is appending with an older `parentId`.
 *
 * **Invariant:** everything the model sees is reconstructible from these
 * records; `project()` is the only path from records to `ChatMessage[]`.
 */

import type { ChatMessage, Cost, ModelRef, ReasoningEffort, Usage } from "@cobble/ai";
import type { AskAnswer, AskRequest, ToolResult } from "@cobble/loop";

export interface RecordBase {
  v: 1;
  id: string;
  parentId: string | null;
  sessionId: string;
  /** ISO 8601. */
  ts: string;
}

export interface Attachment {
  kind: "image" | "pasted-text";
  /** "[Image 1]", "[Pasted text #3 +225 lines]" */
  label: string;
  mediaType?: string;
  bytes?: number;
  lines?: number;
}

export type RecordBody =
  | {
    type: "session-meta";
    title?: string;
    profile: string;
    model: ModelRef;
    cwd: string;
  }
  | { type: "user"; message: ChatMessage; attachments?: Attachment[] }
  | { type: "assistant"; message: ChatMessage; usage: Usage; cost: Cost; stepId: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; args: unknown }
  | { type: "tool-result"; toolCallId: string; result: ToolResult }
  | { type: "ask"; askId: string; request: AskRequest }
  | { type: "ask-answer"; askId: string; answer: AskAnswer }
  | {
    type: "permission-request";
    permId: string;
    toolName: string;
    summary: string;
    args: unknown;
  }
  | {
    type: "permission-answer";
    permId: string;
    decision: "allow-once" | "allow-always" | "deny";
  }
  | {
    type: "summary";
    text: string;
    /** Record id this summary replaces everything up to, inclusive. */
    coversUpTo: string;
    trigger: "auto" | "manual";
  }
  | { type: "model-change"; model: ModelRef; reasoning?: ReasoningEffort }
  /** The session's working directory moved — what the tools read and write. */
  | { type: "cwd-change"; cwd: string }
  | { type: "turn"; phase: "start" | "end"; reason?: string }
  /**
   * Model-invisible operator note.
   *
   * `code` carries the machine-readable cause when there is one (an `AiError`
   * code such as `E_AUTH`), so a UI can offer the right next step instead of
   * printing a provider's raw sentence. Optional, and absent on older records.
   */
  | { type: "info"; level: "info" | "warn" | "error"; text: string; code?: string };

export type SessionRecord = RecordBase & RecordBody;
export type RecordInput = RecordBody;

export type RecordType = SessionRecord["type"];

export interface SessionInfo {
  id: string;
  title: string;
  profile: string;
  model: ModelRef;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  cost: Cost;
  usage: Usage;
  messageCount: number;
}

/** Parse one JSONL line; returns undefined for a torn or unparseable line. */
export function parseRecordLine(line: string): SessionRecord | undefined {
  const trimmed = line.trim();
  if (trimmed === "") return undefined;
  try {
    const parsed = JSON.parse(trimmed) as SessionRecord;
    if (parsed && typeof parsed === "object" && typeof parsed.id === "string" && parsed.v === 1) {
      return parsed;
    }
  } catch {
    // A crash mid-write leaves a partial final line; the reader tolerates it.
  }
  return undefined;
}

export function serializeRecord(record: SessionRecord): string {
  return `${JSON.stringify(record)}\n`;
}

/** First user message, truncated — the session's display title (§7.2). */
export function deriveTitle(records: SessionRecord[]): string {
  for (const record of records) {
    if (record.type !== "user") continue;
    const text = record.message.content
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text).join(" ").replace(/\s+/g, " ").trim();
    if (text) return text.length > 60 ? `${text.slice(0, 57)}…` : text;
  }
  return "New session";
}
