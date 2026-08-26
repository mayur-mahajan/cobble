/**
 * Session projection (PLAN.md §7.2).
 *
 * Walks root → tip along parent links and folds the records into the
 * `ChatMessage[]` the model sees. This is the *only* path from records to
 * messages — UI rendering, resume, forking, compaction, and cost display are all
 * projections of the same log (§1.2.3).
 */

import {
  addCost,
  addUsage,
  type ChatMessage,
  type ContentPart,
  type Cost,
  type ModelRef,
  type ReasoningEffort,
  type Usage,
  ZERO_COST,
  ZERO_USAGE,
} from "@cobble/ai";
import type { AskAnswer, AskRequest } from "@cobble/loop";
import { deriveTitle, type SessionRecord } from "./records.ts";

export interface Projection {
  messages: ChatMessage[];
  totalCost: Cost;
  usage: Usage;
  /** Effective model: latest `model-change` on the path, else `session-meta`. */
  model?: ModelRef;
  reasoning?: ReasoningEffort;
  title: string;
  /** Records on the root→tip path, in order. */
  path: SessionRecord[];
}

/**
 * Resolve the root→tip path. Records form a tree; the tip is the newest record
 * unless one is named, and branching is just appending with an older parentId.
 */
export function resolvePath(records: SessionRecord[], tipId?: string): SessionRecord[] {
  if (records.length === 0) return [];
  const byId = new Map(records.map((r) => [r.id, r]));

  const tip = tipId ? byId.get(tipId) : records[records.length - 1];
  if (!tip) return [];

  const reversed: SessionRecord[] = [];
  const seen = new Set<string>();
  let cursor: SessionRecord | undefined = tip;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    reversed.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return reversed.reverse();
}

function askToText(request: AskRequest, answer: AskAnswer | undefined): string {
  const lines: string[] = [];
  for (const question of request.questions) {
    lines.push(`Q: ${question.question}`);
    const given = answer?.answers[question.id];
    if (!given) {
      lines.push("A: (unanswered)");
      continue;
    }
    const parts = [...(given.selected ?? [])];
    if (given.text) parts.push(given.text);
    lines.push(`A: ${parts.join(", ") || "(no answer)"}`);
  }
  return lines.join("\n");
}

/**
 * Fold the path into messages.
 *
 * - `info` records are dropped (model-invisible).
 * - `tool-call` / `tool-result` records are already inside their assistant/tool
 *   messages, so they are skipped: they exist for UI rendering and audit.
 * - The latest `summary` on the path replaces everything at or before its
 *   `coversUpTo` with one user-role message; the tail is kept verbatim.
 * - `ask` / `permission` pairs become compact `Q:`/`A:` text so the model
 *   remembers what the human said.
 */
export function project(records: SessionRecord[], tipId?: string): Projection {
  const path = resolvePath(records, tipId);

  let model: ModelRef | undefined;
  let reasoning: ReasoningEffort | undefined;
  let usage: Usage = ZERO_USAGE;
  let totalCost: Cost = ZERO_COST;

  // The newest summary wins; everything at or before its boundary is replaced.
  let summaryIndex = -1;
  let boundaryIndex = -1;
  path.forEach((record, index) => {
    if (record.type !== "summary") return;
    const covers = path.findIndex((r) => r.id === record.coversUpTo);
    if (covers === -1) return;
    summaryIndex = index;
    boundaryIndex = covers;
  });

  const messages: ChatMessage[] = [];
  let summaryEmitted = false;
  const pendingAsks = new Map<string, AskRequest>();
  const pendingPerms = new Map<string, { toolName: string; summary: string }>();

  for (const [index, record] of path.entries()) {
    // Usage and cost accumulate over the whole path, summarised or not — the
    // session's spend is a fact about what was sent, not about what remains.
    if (record.type === "assistant") {
      usage = addUsage(usage, record.usage);
      totalCost = addCost(totalCost, record.cost);
    }
    if (record.type === "session-meta") model ??= record.model;
    if (record.type === "model-change") {
      model = record.model;
      if (record.reasoning) reasoning = record.reasoning;
    }

    if (summaryIndex >= 0) {
      // Everything at or before the boundary is replaced by the summary...
      if (index <= boundaryIndex) continue;
      // ...which takes their place at the seam, ahead of the kept tail.
      if (!summaryEmitted) {
        summaryEmitted = true;
        const summary = path[summaryIndex] as Extract<SessionRecord, { type: "summary" }>;
        messages.push({
          role: "user",
          content: [{ type: "text", text: `<conversation summary>\n${summary.text}` }],
        });
      }
    }

    switch (record.type) {
      case "user":
      case "assistant":
        messages.push(record.message);
        break;

      case "ask":
        pendingAsks.set(record.askId, record.request);
        break;

      case "ask-answer": {
        const request = pendingAsks.get(record.askId);
        if (!request) break;
        pendingAsks.delete(record.askId);
        messages.push({
          role: "user",
          content: [{ type: "text", text: askToText(request, record.answer) }],
        });
        break;
      }

      case "permission-request":
        pendingPerms.set(record.permId, { toolName: record.toolName, summary: record.summary });
        break;

      case "permission-answer": {
        const request = pendingPerms.get(record.permId);
        if (!request) break;
        pendingPerms.delete(record.permId);
        // Only a denial changes what the model should do next; an approval is
        // already reflected in the tool result that follows.
        if (record.decision === "deny") {
          messages.push({
            role: "user",
            content: [{
              type: "text",
              text: `Q: Allow ${request.summary}?\nA: denied`,
            }],
          });
        }
        break;
      }

      // Folded into their messages; kept in the log for the UI and for audit.
      case "tool-call":
      case "tool-result":
      case "session-meta":
      case "model-change":
      case "cwd-change":
      case "turn":
      case "info":
      case "summary":
        break;
    }
  }

  // A summary that covers the entire path still belongs in the transcript.
  if (summaryIndex >= 0 && !summaryEmitted) {
    const summary = path[summaryIndex] as Extract<SessionRecord, { type: "summary" }>;
    messages.push({
      role: "user",
      content: [{ type: "text", text: `<conversation summary>\n${summary.text}` }],
    });
  }

  // An ask that never got an answer still shaped the turn; show the question.
  for (const request of pendingAsks.values()) {
    messages.push({
      role: "user",
      content: [{ type: "text", text: askToText(request, undefined) }],
    });
  }

  const summaryRecord = summaryIndex >= 0
    ? path[summaryIndex] as Extract<SessionRecord, { type: "summary" }>
    : undefined;
  const metaTitle = path.find((r) => r.type === "session-meta")?.title;

  return {
    messages,
    totalCost,
    usage,
    model,
    reasoning,
    title: metaTitle ?? (summaryRecord ? firstLine(summaryRecord.text) : deriveTitle(path)),
    path,
  };
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "Compacted session";
  return line.length > 60 ? `${line.slice(0, 57)}…` : line;
}

/** Rough token estimate used by compaction thresholds (chars / 4, §8.3). */
export function estimateTokens(messages: ChatMessage[]): number {
  let chars = 0;
  for (const message of messages) {
    for (const part of message.content) chars += partChars(part);
  }
  return Math.ceil(chars / 4);
}

function partChars(part: ContentPart): number {
  switch (part.type) {
    case "text":
    case "reasoning":
      return part.text.length;
    case "image":
      // Images are billed per-tile, not per-character; a flat estimate keeps the
      // threshold honest without pretending to be exact.
      return 4 * 1_500;
    case "tool-call":
      return JSON.stringify(part.args ?? {}).length + part.toolName.length;
    case "tool-result":
      return part.content.reduce(
        (sum, c) => sum + (c.type === "text" ? c.text.length : 4 * 1_500),
        0,
      );
  }
}
