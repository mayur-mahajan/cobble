/**
 * Permissions plugin (PLAN.md §7.3).
 *
 * Registers the `tool/before` waterfall hook that gates every tool call, appends
 * `permission-request` / `permission-answer` records, and bridges the pending
 * request to the UI via the `permission/pending` runtime event.
 */

import { isAbsolute, resolve } from "@std/path";
import { definePlugin } from "@cobble/kernel";
import type { AnyToolDef, ToolBeforePayload } from "@cobble/loop";
import {
  type PendingPermission,
  type PermissionDecision,
  Permissions,
  type PermissionService,
} from "./service.ts";
import type { PermissionRule } from "../settings.ts";

declare module "@cobble/kernel" {
  interface Context {
    permissions: PermissionService;
  }
  interface Events {
    "permission/pending"(request: PendingPermission): void;
    "permission/resolved"(permId: string, decision: PermissionDecision): void;
  }
}

/** Tools that mutate the filesystem — the `acceptEdits` fast-path (§7.3). */
const EDIT_TOOLS = new Set(["write", "edit"]);

/**
 * Canonical specifier for a call. A tool declares its own via `specifier`;
 * without one, rules can only match at tool granularity.
 */
export function specifierFor(
  tool: AnyToolDef | undefined,
  args: unknown,
  cwd: string,
): string | undefined {
  if (!tool) return undefined;
  try {
    return tool.specifier?.(args as never, cwd);
  } catch {
    return undefined;
  }
}

/** Plain-language summary for the permission card (§12.2). */
export function summarizeCall(
  tool: AnyToolDef | undefined,
  call: { toolName: string; args: unknown },
): string {
  const label = tool?.label ?? call.toolName;
  try {
    const detail = tool?.summarize?.(call.args as never);
    return detail ? `${label} · ${detail}` : label;
  } catch {
    return label;
  }
}

export function isWithinCwd(specifier: string | undefined, cwd: string): boolean {
  if (!specifier || !cwd) return false;
  // A relative specifier was resolved against cwd by the tool itself.
  if (!isAbsolute(specifier)) return true;
  const target = resolve(specifier);
  const base = resolve(cwd);
  return target === base || target.startsWith(`${base}/`) || target.startsWith(`${base}\\`);
}

export const permissionsPlugin = definePlugin({
  name: "permissions",
  inject: ["settings", "sessions"],
  provide: ["permissions"],
  apply: (ctx) => {
    const permissions = new Permissions({
      getMode: () => ctx.settings.get().permissions.mode,
      getRules: () => ctx.settings.get().permissions.rules,

      persistRule: async (rule: PermissionRule) => {
        const current = ctx.settings.get().permissions.rules;
        const exists = current.some((r) =>
          r.tool === rule.tool && r.specifier === rule.specifier && r.action === rule.action
        );
        if (exists) return;
        await ctx.settings.update({ permissions: { rules: [...current, rule] } });
      },

      onPending: (pending) => {
        if (pending.sessionId) {
          void ctx.sessions.append(pending.sessionId, {
            type: "permission-request",
            permId: pending.permId,
            toolName: pending.toolName,
            summary: pending.summary,
            args: pending.args,
          });
        }
        ctx.emit("permission/pending", pending);
      },

      onResolved: (pending, decision) => {
        if (pending.sessionId) {
          void ctx.sessions.append(pending.sessionId, {
            type: "permission-answer",
            permId: pending.permId,
            decision,
          });
        }
        ctx.emit("permission/resolved", pending.permId, decision);
      },
    });

    ctx.provide("permissions", permissions);
    ctx.effect(() => () => permissions.cancelAll("deny"), "pending permissions");

    // Prepended so the gate runs before any other `tool/before` hook can act on
    // a call that may never be allowed to execute.
    ctx.on(
      "tool/before",
      (async (
        payload: ToolBeforePayload,
        next: (p?: ToolBeforePayload) => Promise<ToolBeforePayload>,
      ) => {
        const { call, tool, sessionId, cwd } = payload;
        const specifier = specifierFor(tool, call.args, cwd);

        const action = permissions.check(call.toolName, specifier, {
          readOnly: tool?.readOnly ?? false,
          isEdit: EDIT_TOOLS.has(call.toolName),
          withinCwd: isWithinCwd(specifier, cwd),
        });

        if (action === "allow") return await next(payload);

        const summary = summarizeCall(tool, call);
        if (action === "deny") {
          return { ...payload, deny: `Blocked by a permission rule: ${summary}.` };
        }

        const decision = await permissions.request({
          toolName: call.toolName,
          specifier,
          summary,
          args: call.args,
          sessionId: sessionId ?? "",
          toolCallId: call.toolCallId,
        });

        if (decision === "deny") return { ...payload, deny: `Declined: ${summary}.` };
        return await next(payload);
      }) as never,
      { prepend: true },
    );
  },
});
