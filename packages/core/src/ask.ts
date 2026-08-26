/**
 * `ask_user` tool + AskService (PLAN.md §8.1).
 *
 * This is the primary non-technical-user interaction seam: instead of guessing,
 * the agent asks a structured question and the UI renders it as a form. The
 * question and its answer are both recorded, so the projection can replay them
 * as `Q:`/`A:` text and the model remembers what the human said.
 */

import { z } from "zod";
import { ulid } from "@std/ulid";
import { definePlugin } from "@cobble/kernel";
import {
  type AskAnswer,
  type AskRequest,
  defineTool,
  errorResult,
  registerTool,
  type ToolResult,
} from "@cobble/loop";

export interface PendingAsk {
  askId: string;
  sessionId: string;
  request: AskRequest;
}

export interface AskService {
  /** Called by the tool; resolves when a UI (or auto-answerer) responds. */
  ask(sessionId: string, request: AskRequest): Promise<AskAnswer>;
  answer(askId: string, answer: AskAnswer): boolean;
  pending(): PendingAsk[];
  /**
   * Release parked questions without an answer — the person aborted the turn.
   * Scoped to one session, or all of them on shutdown. Returns how many.
   */
  cancel(sessionId?: string): number;
  /** Headless runs answer automatically; see §8.5. */
  setAutoAnswer(fn: ((req: PendingAsk) => AskAnswer | undefined) | undefined): void;
  cancelAll(): void;
}

declare module "@cobble/kernel" {
  interface Context {
    ask: AskService;
  }
  interface Events {
    "ask/pending"(askId: string, request: AskRequest, sessionId: string): void;
    "ask/answered"(askId: string, answer: AskAnswer, sessionId: string): void;
  }
}

export class Asks implements AskService {
  private readonly waiting = new Map<
    string,
    { pending: PendingAsk; resolve: (a: AskAnswer) => void }
  >();
  private autoAnswer: ((req: PendingAsk) => AskAnswer | undefined) | undefined;

  constructor(
    private readonly onPending: (pending: PendingAsk) => void,
    private readonly onAnswered: (pending: PendingAsk, answer: AskAnswer) => void,
  ) {}

  ask(sessionId: string, request: AskRequest): Promise<AskAnswer> {
    const askId = ulid();
    const pending: PendingAsk = { askId, sessionId, request };

    const automatic = this.autoAnswer?.(pending);
    if (automatic) {
      this.onPending(pending);
      this.onAnswered(pending, automatic);
      return Promise.resolve(automatic);
    }

    return new Promise<AskAnswer>((resolve) => {
      this.waiting.set(askId, { pending, resolve });
      this.onPending(pending);
    });
  }

  answer(askId: string, answer: AskAnswer): boolean {
    const entry = this.waiting.get(askId);
    if (!entry) return false;
    this.waiting.delete(askId);
    this.onAnswered(entry.pending, answer);
    entry.resolve(answer);
    return true;
  }

  pending(): PendingAsk[] {
    return [...this.waiting.values()].map((e) => e.pending);
  }

  setAutoAnswer(fn: ((req: PendingAsk) => AskAnswer | undefined) | undefined): void {
    this.autoAnswer = fn;
  }

  /**
   * Release parked questions as *cancelled*.
   *
   * Not "answered with nothing": an empty answer is something the model would
   * read and act on, and the person who pressed Stop asked for the opposite.
   */
  cancel(sessionId?: string): number {
    let released = 0;
    for (const [askId, entry] of this.waiting) {
      if (sessionId && entry.pending.sessionId !== sessionId) continue;
      this.waiting.delete(askId);
      const answer: AskAnswer = { answers: {}, cancelled: true };
      this.onAnswered(entry.pending, answer);
      entry.resolve(answer);
      released++;
    }
    return released;
  }

  /** Everything, everywhere — shutdown. */
  cancelAll(): void {
    this.cancel();
  }
}

const QuestionSchema = z.object({
  id: z.string().min(1).describe("Stable identifier used to key the answer"),
  question: z.string().min(1),
  header: z.string().max(12).optional().describe("Short chip label, at most 12 characters"),
  kind: z.enum(["select", "multiselect", "text", "confirm"]),
  options: z.array(z.object({
    label: z.string().min(1),
    description: z.string().optional().describe("Secondary text shown under the option"),
  })).min(2).max(6).optional(),
  allowOther: z.boolean().optional().describe("Offer a free-text 'Other…' entry"),
});

/** Render the answers as text the model can act on. */
export function formatAnswers(request: AskRequest, answer: AskAnswer): string {
  const lines: string[] = [];
  for (const question of request.questions) {
    const given = answer.answers[question.id];
    const parts = [...(given?.selected ?? [])];
    if (given?.text) parts.push(given.text);
    lines.push(`${question.question}\n→ ${parts.join(", ") || "(no answer)"}`);
  }
  return lines.join("\n\n");
}

/**
 * The tool reaches the human through `tctx.ask`, which the app wires to this
 * service per session — the parameter documents that dependency and keeps the
 * factory shape uniform with the other tool factories.
 */
export function createAskTool(_service: AskService) {
  return defineTool({
    name: "ask_user",
    label: "Ask",
    description:
      "Ask the person a structured question and wait for their answer. Use this whenever a " +
      "choice is genuinely theirs to make — a folder, a tone, a trade-off — rather than " +
      "guessing. Prefer 2–6 concrete options over open text.",
    // Asking is not a side effect; it is auto-allowed in every mode (§10.2).
    readOnly: true,
    concurrency: "sequential",
    parameters: z.object({
      questions: z.array(QuestionSchema).min(1).max(4),
    }),
    summarize: (args) =>
      args.questions.length === 1
        ? args.questions[0]!.question
        : `${args.questions.length} questions`,
    execute: async (args, tctx): Promise<ToolResult> => {
      for (const question of args.questions) {
        if ((question.kind === "select" || question.kind === "multiselect") && !question.options) {
          return errorResult(
            `Question "${question.id}" is a ${question.kind} but has no options. Provide 2–6.`,
          );
        }
      }

      const request: AskRequest = { questions: args.questions };
      const answer = await tctx.ask(request);

      // Cancelled means the turn is ending. Returning an error rather than a
      // formatted blank keeps a made-up answer out of the transcript.
      if (answer.cancelled) return errorResult("The person cancelled the question.");

      return {
        content: [{ type: "text", text: formatAnswers(request, answer) }],
        detail: { request, answer },
      };
    },
  });
}

export const askPlugin = definePlugin({
  name: "ask",
  inject: ["tools", "sessions"],
  provide: ["ask"],
  apply: (ctx) => {
    const service = new Asks(
      (pending) => {
        if (pending.sessionId) {
          void ctx.sessions.append(pending.sessionId, {
            type: "ask",
            askId: pending.askId,
            request: pending.request,
          });
        }
        ctx.emit("ask/pending", pending.askId, pending.request, pending.sessionId);
      },
      (pending, answer) => {
        if (pending.sessionId) {
          void ctx.sessions.append(pending.sessionId, {
            type: "ask-answer",
            askId: pending.askId,
            answer,
          });
        }
        ctx.emit("ask/answered", pending.askId, answer, pending.sessionId);
      },
    );

    ctx.provide("ask", service);
    ctx.effect(() => () => service.cancelAll(), "pending asks");
    registerTool(ctx, createAskTool(service));
  },
});
