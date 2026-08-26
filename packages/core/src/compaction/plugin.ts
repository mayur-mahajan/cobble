/**
 * Compaction plugin (PLAN.md §8.3).
 *
 * Hooks `loop/pre-step` to compact before a step that would overflow, and
 * registers `/compact` for the manual path.
 */

import { definePlugin } from "@cobble/kernel";
import type { PreStepPayload } from "@cobble/loop";
import { Compactor } from "./compactor.ts";
import { registerCommand } from "../commands/plugin.ts";

declare module "@cobble/kernel" {
  interface Context {
    compaction: Compactor;
  }
  interface Events {
    "compaction/done"(sessionId: string, trigger: "auto" | "manual"): void;
    /** Waterfall: customise the summarisation prompt. */
    "compaction/prompt"(
      payload: { prompt: string; sessionId: string },
      next: (
        payload?: { prompt: string; sessionId: string },
      ) => Promise<{ prompt: string; sessionId: string }>,
    ):
      | { prompt: string; sessionId: string }
      | Promise<{ prompt: string; sessionId: string }>
      | void;
  }
}

export const compactionPlugin = definePlugin({
  name: "compaction",
  inject: ["settings", "sessions", "llm", "commands"],
  provide: ["compaction"],
  apply: (ctx) => {
    const compactor = new Compactor({ ctx, sessions: ctx.sessions });
    ctx.provide("compaction", compactor);

    ctx.on(
      "loop/pre-step",
      (async (
        payload: PreStepPayload,
        next: (p?: PreStepPayload) => Promise<PreStepPayload>,
      ) => {
        const { sessionId, request } = payload;
        if (!sessionId) return await next(payload);
        if (!compactor.shouldCompact(request.messages, request.model)) return await next(payload);

        const result = await compactor.compact(sessionId, {
          trigger: "auto",
          model: request.model,
        });
        if (!result.compacted) {
          ctx.logger.warn(`auto-compaction skipped: ${result.reason}`);
          return await next(payload);
        }

        // Rebuild the request from the newly compacted projection.
        const projection = await ctx.sessions.project(sessionId);
        const system = request.messages.filter((m) => m.role === "system");
        return await next({
          ...payload,
          request: { ...request, messages: [...system, ...projection.messages] },
        });
      }) as never,
    );

    registerCommand(ctx, {
      name: "compact",
      description: "Summarise the earlier conversation to free up context",
      argumentHint: "[instructions]",
      args: [{
        name: "instructions",
        description: "What the summary should pay particular attention to",
        variadic: true,
      }],
      run: async ({ args, sessionId, ctx: scoped }) => {
        const result = await scoped.compaction.compact(sessionId, {
          instructions: args.join(" ") || undefined,
          trigger: "manual",
        });
        if (!result.compacted) return { kind: "message", text: `Not compacted — ${result.reason}` };
        const saved = result.before && result.after
          ? ` · ${result.before.toLocaleString()} → ${result.after.toLocaleString()} tokens`
          : "";
        return { kind: "message", text: `Compacted${saved}` };
      },
    });
  },
});
