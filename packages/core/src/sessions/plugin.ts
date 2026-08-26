/**
 * Sessions plugin (PLAN.md §7.2).
 *
 * Provides `ctx.sessions` and `ctx.kv`, plus `attachRecorder`, which subscribes
 * to a running turn's LoopEvents and appends the matching records. The loop
 * itself stays persistence-free.
 */

import { definePlugin, type Disposer } from "@cobble/kernel";
import type { LoopEvent } from "@cobble/loop";
import { JsonlSessionStore, type SessionStore } from "./store.ts";
import type { SessionRecord } from "./records.ts";

declare module "@cobble/kernel" {
  interface Context {
    sessions: SessionStore;
    kv: Deno.Kv;
  }
  interface Events {
    /** A record was appended — the durable plane's notification channel. */
    "session/record"(sessionId: string, record: SessionRecord): void;
    "session/created"(sessionId: string): void;
    "session/deleted"(sessionId: string): void;
  }
}

export interface SessionsConfig {
  /** Override the KV path; tests pass `:memory:`. */
  kvPath?: string;
}

export const sessionsPlugin = definePlugin<SessionsConfig | undefined>({
  name: "sessions",
  inject: ["paths"],
  provide: ["sessions", "kv"],
  apply: async (ctx, config) => {
    const kvPath = config?.kvPath ?? ctx.paths.kv;
    const kv = await Deno.openKv(kvPath);
    ctx.effect(() => () => kv.close(), "kv");
    ctx.provide("kv", kv);

    const store = new JsonlSessionStore({
      dir: ctx.paths.sessions,
      kv,
      defaultCwd: ctx.paths.workspace,
    });
    ctx.effect(() => () => store.close(), "session handles");

    // Wrap the store so every mutation also emits on the runtime plane. Written
    // out rather than spread, because a class instance's methods live on the
    // prototype and would not survive `{...store}`.
    const announcing: SessionStore = {
      create: async (meta) => {
        const info = await store.create(meta);
        ctx.emit("session/created", info.id);
        return info;
      },
      append: async (sessionId, rec) => {
        const record = await store.append(sessionId, rec);
        ctx.emit("session/record", sessionId, record);
        return record;
      },
      delete: async (sessionId) => {
        await store.delete(sessionId);
        ctx.emit("session/deleted", sessionId);
      },
      read: (id) => store.read(id),
      list: (opts) => store.list(opts),
      info: (id) => store.info(id),
      setTip: (id, rec) => store.setTip(id, rec),
      getTip: (id) => store.getTip(id),
      rename: (id, title) => store.rename(id, title),
      spend: () => store.spend(),
      setCwd: async (id, cwd) => {
        const resolved = await store.setCwd(id, cwd);
        // The record went through the raw store, so announce it here.
        ctx.emit("session/record", id, (await store.read(id)).at(-1)!);
        return resolved;
      },
      project: (id) => store.project(id),
      reindex: () => store.reindex(),
      close: () => store.close(),
    };

    ctx.provide("sessions", announcing);
  },
});

/**
 * Translate one turn's LoopEvents into session records (§7.2).
 *
 * Assistant messages are recorded at `step-end` so usage and cost are known;
 * tool calls and results get their own records for the UI and for audit, even
 * though the projection folds them back into messages.
 */
export function createRecorder(
  store: SessionStore,
  sessionId: string,
): (event: LoopEvent) => Promise<void> {
  let stepId = "";
  const pendingCalls = new Map<string, { toolName: string; args: unknown }>();
  /** Assistant message for the current step, captured from `messages`. */
  let pendingAssistant: Extract<LoopEvent, { type: "messages" }>["appended"][number] | undefined;

  return async (event: LoopEvent): Promise<void> => {
    switch (event.type) {
      case "turn-start":
        await store.append(sessionId, { type: "turn", phase: "start" });
        break;

      case "step-start":
        stepId = event.stepId;
        break;

      case "messages":
        for (const message of event.appended) {
          if (message.role === "assistant") {
            // Held until step-end, where usage and cost are available.
            pendingAssistant = message;
          } else if (message.role === "user") {
            // Steered content mid-turn; tool messages are covered by the
            // tool-call/tool-result records above.
            await store.append(sessionId, { type: "user", message });
          }
        }
        break;

      case "tool-start":
        pendingCalls.set(event.toolCallId, { toolName: event.toolName, args: event.args });
        await store.append(sessionId, {
          type: "tool-call",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        });
        break;

      case "tool-end":
        pendingCalls.delete(event.toolCallId);
        await store.append(sessionId, {
          type: "tool-result",
          toolCallId: event.toolCallId,
          result: event.result,
        });
        break;

      case "step-end":
        if (pendingAssistant) {
          await store.append(sessionId, {
            type: "assistant",
            message: pendingAssistant,
            usage: event.usage,
            cost: event.cost,
            stepId: stepId || event.stepId,
          });
          pendingAssistant = undefined;
        }
        break;

      case "turn-end":
        await store.append(sessionId, {
          type: "turn",
          phase: "end",
          reason: event.reason,
        });
        if (event.reason === "error" && event.error) {
          await store.append(sessionId, {
            type: "info",
            level: "error",
            ...describeError(event.error),
          });
        }
        break;

      default:
        break;
    }
  };
}

export type { Disposer };

/**
 * Turn a thrown turn error into a record a person can act on.
 *
 * A provider's own sentence ("x-api-key header is required") is accurate and
 * useless: it names a header, not the thing to do. The `code` travels with the
 * record so the UI can offer the right next step (§16: fact + action).
 */
export function describeError(error: unknown): { text: string; code?: string } {
  const candidate = error as { name?: string; code?: string; provider?: string; message?: string };
  const message = error instanceof Error ? error.message : String(error);

  if (candidate?.name !== "AiError" || !candidate.code) return { text: message };

  const provider = candidate.provider ? titleCase(candidate.provider) : "The provider";
  switch (candidate.code) {
    case "E_AUTH":
      // "header is required" means none was sent at all, which is a different
      // thing to fix than a key the provider looked at and refused.
      return /required|missing|no api key/i.test(message)
        ? { code: candidate.code, text: `${provider} needs an API key` }
        : { code: candidate.code, text: `${provider} rejected the API key` };
    case "E_RATE_LIMIT":
      return { code: candidate.code, text: `${provider} is rate limiting this key` };
    case "E_OVERLOADED":
      return { code: candidate.code, text: `${provider} is overloaded` };
    case "E_CONTEXT_LENGTH":
      return { code: candidate.code, text: "The conversation is longer than the context window" };
    case "E_NETWORK":
      return { code: candidate.code, text: `Could not reach ${provider}` };
    case "E_ABORTED":
      return { code: candidate.code, text: "Stopped" };
    default:
      return { code: candidate.code, text: message };
  }
}

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
