/**
 * Compaction (PLAN.md §8.3).
 *
 * Summarise the head of a session so the tail keeps fitting. The boundary is
 * chosen so it never splits a step and never lands between an assistant's
 * tool-call message and the tool results that answer it — a request with a
 * dangling tool_use is rejected by every provider.
 */

import type { ChatMessage, ModelRef } from "@cobble/ai";
import type { Context } from "@cobble/kernel";
import { estimateTokens, project } from "../sessions/projection.ts";
import type { SessionRecord } from "../sessions/records.ts";
import type { SessionStore } from "../sessions/store.ts";

export const SUMMARY_PROMPT =
  `You are compacting a conversation so it can continue in a smaller context.

Write a summary of everything above under exactly these headings, in this order:

## Goal
What the person is ultimately trying to achieve.

## State
Where things stand right now.

## Key decisions
Choices that were made and the reasons, so they are not relitigated.

## Files and artifacts touched
Paths and what changed in each.

## Open questions
Anything unresolved, including anything the person was asked and has not answered.

## Next steps
What should happen next.

Be specific: names, paths, commands, and values, not descriptions of them. Preserve
anything the work cannot continue without. Omit a heading's content only if there
genuinely is none — keep the heading.`;

export interface CompactionSettings {
  auto: boolean;
  thresholdRatio: number;
  keepTailTokens: number;
}

export interface BoundaryResult {
  /** Record id the summary covers up to, inclusive. Undefined ⇒ nothing to do. */
  coversUpTo?: string;
  /** Messages that will be summarised. */
  head: ChatMessage[];
  /** Messages kept verbatim. */
  tail: ChatMessage[];
}

/**
 * Choose the compaction boundary.
 *
 * Walks backwards accumulating the tail until `keepTailTokens` is reached, then
 * moves the boundary *earlier* as needed so it sits on a message boundary that
 * is safe to cut: never between an assistant tool-call and its tool results.
 */
export function chooseBoundary(
  records: SessionRecord[],
  keepTailTokens: number,
): BoundaryResult {
  // Only records that produce a message can be a boundary.
  const messageRecords = records.filter(
    (r): r is Extract<SessionRecord, { type: "user" | "assistant" }> =>
      r.type === "user" || r.type === "assistant",
  );
  if (messageRecords.length <= 2) {
    return { head: [], tail: messageRecords.map((r) => r.message) };
  }

  let tailTokens = 0;
  let splitIndex = messageRecords.length;
  for (let i = messageRecords.length - 1; i >= 0; i--) {
    tailTokens += estimateTokens([messageRecords[i]!.message]);
    if (tailTokens >= keepTailTokens) {
      splitIndex = i;
      break;
    }
    splitIndex = i;
  }

  // Never cut between an assistant that called tools and the tool message that
  // answers it — move the boundary back to before the assistant.
  const hasToolCall = (message: ChatMessage) => message.content.some((p) => p.type === "tool-call");
  while (
    splitIndex > 0 &&
    hasToolCall(messageRecords[splitIndex - 1]!.message) === false &&
    messageRecords[splitIndex]?.message.role === "assistant" &&
    hasToolCall(messageRecords[splitIndex]!.message)
  ) {
    splitIndex--;
  }
  // Prefer starting the tail on a user message, so the kept context reads as a
  // conversation rather than half of an exchange.
  while (splitIndex > 0 && messageRecords[splitIndex]?.message.role !== "user") {
    splitIndex--;
  }

  if (splitIndex <= 0) return { head: [], tail: messageRecords.map((r) => r.message) };

  const boundaryRecord = messageRecords[splitIndex - 1]!;
  return {
    coversUpTo: boundaryRecord.id,
    head: messageRecords.slice(0, splitIndex).map((r) => r.message),
    tail: messageRecords.slice(splitIndex).map((r) => r.message),
  };
}

export interface CompactorDeps {
  ctx: Context;
  sessions: SessionStore;
}

export interface CompactResult {
  compacted: boolean;
  reason?: string;
  summary?: string;
  coversUpTo?: string;
  /** Tokens before and after, for the UI's divider caption. */
  before?: number;
  after?: number;
}

export class Compactor {
  constructor(private readonly deps: CompactorDeps) {}

  /** Summarise a session's head into a `summary` record. */
  async compact(
    sessionId: string,
    options: { instructions?: string; trigger?: "auto" | "manual"; model?: ModelRef } = {},
  ): Promise<CompactResult> {
    const { ctx, sessions } = this.deps;
    const records = await sessions.read(sessionId);
    const tip = await sessions.getTip(sessionId);
    const projection = project(records, tip);

    const settings = ctx.settings.get().compaction;
    const boundary = chooseBoundary(projection.path, settings.keepTailTokens);

    if (!boundary.coversUpTo || boundary.head.length === 0) {
      return { compacted: false, reason: "nothing to compact yet" };
    }

    const model = options.model ?? projection.model;
    if (!model) return { compacted: false, reason: "no model is bound to this session" };

    // Plugins may customise the prompt (§8.3).
    const prompt = await ctx.waterfall<{ prompt: string; sessionId: string }>(
      "compaction/prompt",
      { prompt: SUMMARY_PROMPT, sessionId },
    );

    const instructions = options.instructions
      ? `${prompt.prompt}\n\nThe person also asked: ${options.instructions}`
      : prompt.prompt;

    const response = await ctx.llm.complete({
      model,
      messages: [
        ...boundary.head,
        { role: "user", content: [{ type: "text", text: instructions }] },
      ],
      maxOutputTokens: 4000,
    });

    const summary = response.message.content
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text).join("\n").trim();

    if (!summary) return { compacted: false, reason: "the model returned an empty summary" };

    const before = estimateTokens(projection.messages);
    await sessions.append(sessionId, {
      type: "summary",
      text: summary,
      coversUpTo: boundary.coversUpTo,
      trigger: options.trigger ?? "manual",
    });

    const after = estimateTokens([
      { role: "user", content: [{ type: "text", text: summary }] },
      ...boundary.tail,
    ]);

    ctx.emit("compaction/done", sessionId, options.trigger ?? "manual");
    return { compacted: true, summary, coversUpTo: boundary.coversUpTo, before, after };
  }

  /** Should the next step compact first? */
  shouldCompact(messages: ChatMessage[], model: ModelRef | undefined): boolean {
    const { ctx } = this.deps;
    const settings = ctx.settings.get().compaction;
    if (!settings.auto || !model) return false;
    const window = ctx.llm.catalog.contextWindow(model);
    if (!window) return false;
    return estimateTokens(messages) > settings.thresholdRatio * window;
  }
}
