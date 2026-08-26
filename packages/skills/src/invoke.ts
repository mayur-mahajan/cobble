/**
 * Skill invocation (PLAN.md §9.3).
 *
 * The `skill` tool returns the SKILL.md body plus the skill's absolute directory,
 * so the model can read supporting files with the tools it already has. If the
 * skill declares `allowed-tools`, a turn-scoped `tool/before` hook denies
 * anything outside that list until the turn ends.
 */

import { z } from "zod";
import type { Context, Disposer } from "@cobble/kernel";
import { defineTool, errorResult, type ToolBeforePayload, type ToolResult } from "@cobble/loop";
import type { SkillService } from "./loader.ts";

/** Tools a skill may always use, whatever its allowlist says. */
export const ALWAYS_ALLOWED = new Set(["ask_user", "skill"]);

/**
 * Track which skills are active in which turn, so the allowlist lifts when the
 * turn ends rather than lingering into the next one.
 */
export class SkillScope {
  private readonly active = new Map<string, Set<string>>();
  private hook: Disposer | undefined;

  constructor(private readonly ctx: Context) {}

  /** Restrict `turnId` to `allowed` (plus the always-allowed set). */
  activate(turnId: string, skillName: string, allowed: string[]): void {
    const existing = this.active.get(turnId);
    // Two skills in one turn intersect: the model may only use what both permit.
    const next = existing ? new Set([...allowed].filter((t) => existing.has(t))) : new Set(allowed);
    this.active.set(turnId, next);
    this.ensureHook();
    void skillName;
  }

  clear(turnId: string): void {
    this.active.delete(turnId);
    if (this.active.size === 0) {
      this.hook?.();
      this.hook = undefined;
    }
  }

  allowedFor(turnId: string): Set<string> | undefined {
    return this.active.get(turnId);
  }

  private ensureHook(): void {
    if (this.hook) return;
    this.hook = this.ctx.on(
      "tool/before",
      (async (
        payload: ToolBeforePayload,
        next: (p?: ToolBeforePayload) => Promise<ToolBeforePayload>,
      ) => {
        const allowed = this.active.get(payload.turnId);
        if (!allowed) return await next(payload);
        const name = payload.call.toolName;
        if (ALWAYS_ALLOWED.has(name) || allowed.has(name)) return await next(payload);
        return {
          ...payload,
          deny: `The active skill limits this turn to: ${
            [...allowed].sort().join(", ")
          }. ${name} is not available here.`,
        };
      }) as never,
    );
  }

  /**
   * Lift a turn's restrictions when it ends. The plugin wires this to
   * `loop/turn-end`, so an allowlist never leaks into the next turn.
   */
  onTurnEnd(turnId: string): void {
    this.clear(turnId);
  }

  /** Drop every restriction (plugin unload). */
  dispose(): void {
    this.active.clear();
    this.hook?.();
    this.hook = undefined;
  }
}

export function createSkillTool(skills: SkillService, scope: SkillScope) {
  return defineTool({
    name: "skill",
    label: "Use skill",
    description:
      "Load a skill: a written procedure for a recurring kind of work. Call this when one of " +
      "the listed skills matches the task, then follow the instructions it returns.",
    readOnly: true,
    concurrency: "sequential",
    parameters: z.object({
      name: z.string().describe("Skill name, exactly as listed"),
      args: z.string().optional().describe("Anything the skill's argument hint asks for"),
    }),
    summarize: (args) => args.name,
    execute: ({ name, args }, tctx): Promise<ToolResult> => {
      const meta = skills.get(name);
      if (!meta) {
        const available = skills.list()
          .filter((s) => !s.disableModelInvocation)
          .map((s) => s.name);
        return Promise.resolve(errorResult(
          `No skill named "${name}". Available: ${available.join(", ") || "(none)"}.`,
        ));
      }
      if (meta.disableModelInvocation) {
        return Promise.resolve(errorResult(
          `"${name}" can only be started by the person, with /${name}.`,
        ));
      }

      const body = skills.readBody(name) ?? "";
      if (meta.allowedTools?.length) {
        scope.activate(tctx.turnId, name, meta.allowedTools);
      }

      const header = [
        `Skill: ${name}`,
        `Skill directory: ${meta.dir}`,
        args ? `Arguments: ${args}` : "",
        meta.allowedTools?.length
          ? `While this skill is active you may use only: ${meta.allowedTools.join(", ")}.`
          : "",
      ].filter(Boolean).join("\n");

      return Promise.resolve({
        content: [{ type: "text", text: `${header}\n\n${body}` }],
        detail: { name, dir: meta.dir, source: meta.source },
      });
    },
  });
}

/** Prompt parts a `/name` invocation produces (§9.3). */
export function skillPromptParts(
  meta: { name: string; dir: string },
  body: string,
  args: string,
): Array<{ type: "text"; text: string }> {
  const header = [
    `Skill: ${meta.name}`,
    `Skill directory: ${meta.dir}`,
    args ? `Arguments: ${args}` : "",
  ].filter(Boolean).join("\n");
  return [{ type: "text", text: `${header}\n\n${body}` }];
}
