/**
 * Skill authoring tools (PLAN.md §9.3).
 *
 * Together with extension authoring (§8.4) this is how the agent extends itself:
 * a skill captures a *procedure* it worked out, so the next occasion starts from
 * the answer rather than from scratch. Writing one is permission-gated.
 */

import { z } from "zod";
import { defineTool, errorResult, type ToolResult } from "@cobble/loop";
import type { SkillService } from "./loader.ts";
import { SKILL_NAME_PATTERN } from "./format.ts";

/** The permission slice these tools need; core's service satisfies it. */
export interface SkillPermissionPort {
  request(req: {
    toolName: string;
    specifier?: string;
    summary: string;
    args: unknown;
    sessionId: string;
  }): Promise<"allow-once" | "allow-always" | "deny">;
}

export interface AuthoringDeps {
  skills: SkillService;
  permissions: SkillPermissionPort;
}

export function createSkillAuthoringTools(deps: AuthoringDeps) {
  const skillCreate = defineTool({
    name: "skill_create",
    label: "Create skill",
    description:
      "Write a new skill: a reusable procedure, in markdown, that you (or the person) can " +
      "invoke later by name. Use this after working out how to do something that will recur. " +
      "The description you give is what future-you sees when deciding whether to use it, so " +
      "make it say when the skill applies. Requires the person's approval.",
    parameters: z.object({
      name: z.string().regex(SKILL_NAME_PATTERN, "lowercase letters, digits, and dashes"),
      description: z.string().min(1).max(1024).describe(
        "One line: what it does and when to use it",
      ),
      instructions: z.string().min(1).describe("The procedure, in markdown"),
      argumentHint: z.string().optional().describe('e.g. "[topic]"'),
      allowedTools: z.array(z.string()).optional().describe(
        "Restrict the turn to these tools while the skill is active",
      ),
      files: z.array(z.object({
        path: z.string().describe("Relative to the skill directory"),
        content: z.string(),
      })).optional().describe("Supporting files, e.g. references/checklist.md"),
    }),
    summarize: (args) => args.name,
    specifier: (args) => args.name,
    execute: async (args, tctx): Promise<ToolResult> => {
      const existing = deps.skills.get(args.name);
      if (existing) {
        return errorResult(
          `A skill named "${args.name}" already exists (${existing.source}). Use skill_update, ` +
            `or pick another name.`,
        );
      }

      const decision = await deps.permissions.request({
        toolName: "skill_create",
        specifier: args.name,
        summary: `Create skill "${args.name}" — ${args.description}`,
        args: { name: args.name, description: args.description },
        sessionId: tctx.sessionId ?? "",
      });
      if (decision === "deny") {
        return errorResult(`Declined: the skill "${args.name}" was not created.`);
      }

      try {
        const meta = await deps.skills.create(args);
        return {
          content: [{
            type: "text",
            text: `Created skill "${meta.name}" at ${meta.dir}. It is available from the next ` +
              `step, and to the person as /${meta.name}.`,
          }],
          detail: meta,
        };
      } catch (error) {
        return errorResult(
          `Could not create "${args.name}": ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
  });

  const skillUpdate = defineTool({
    name: "skill_update",
    label: "Update skill",
    description: "Revise an existing skill's description or instructions.",
    parameters: z.object({
      name: z.string(),
      description: z.string().max(1024).optional(),
      instructions: z.string().optional(),
    }),
    summarize: (args) => args.name,
    specifier: (args) => args.name,
    execute: async (args, tctx): Promise<ToolResult> => {
      const existing = deps.skills.get(args.name);
      if (!existing) return errorResult(`No skill named "${args.name}".`);
      if (existing.source === "builtin") {
        return errorResult(`"${args.name}" is built in and cannot be edited.`);
      }
      if (!args.description && !args.instructions) {
        return errorResult("Give a new description, new instructions, or both.");
      }

      const decision = await deps.permissions.request({
        toolName: "skill_update",
        specifier: args.name,
        summary: `Rewrite skill "${args.name}"`,
        args,
        sessionId: tctx.sessionId ?? "",
      });
      if (decision === "deny") return errorResult(`Declined: "${args.name}" was not changed.`);

      try {
        const meta = await deps.skills.update(args.name, args);
        return { content: [{ type: "text", text: `Updated "${meta.name}".` }], detail: meta };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const skillRemove = defineTool({
    name: "skill_remove",
    label: "Remove skill",
    description: "Delete a skill and its directory. Requires approval.",
    parameters: z.object({ name: z.string() }),
    summarize: (args) => args.name,
    specifier: (args) => args.name,
    execute: async ({ name }, tctx): Promise<ToolResult> => {
      const existing = deps.skills.get(name);
      if (!existing) return errorResult(`No skill named "${name}".`);
      if (existing.source === "builtin") {
        return errorResult(`"${name}" is built in and cannot be removed.`);
      }

      const decision = await deps.permissions.request({
        toolName: "skill_remove",
        specifier: name,
        summary: `Delete skill "${name}" and its files`,
        args: { name },
        sessionId: tctx.sessionId ?? "",
      });
      if (decision === "deny") return errorResult(`Declined: "${name}" was not removed.`);

      const removed = await deps.skills.remove(name);
      return removed
        ? { content: [{ type: "text", text: `Removed "${name}".` }] }
        : errorResult(`Could not remove "${name}".`);
    },
  });

  const skillList = defineTool({
    name: "skill_list",
    label: "List skills",
    description:
      "List every skill with its description and source. The system prompt already lists the " +
      "ones you can invoke; use this to see user-only skills and where each lives.",
    readOnly: true,
    parameters: z.object({}),
    execute: (): Promise<ToolResult> => {
      const skills = deps.skills.list();
      if (skills.length === 0) {
        return Promise.resolve({ content: [{ type: "text", text: "No skills are installed." }] });
      }
      const lines = skills.map((s) => {
        const flags = [
          s.source,
          s.disableModelInvocation ? "user-only" : "",
          s.userInvocable ? "" : "model-only",
        ].filter(Boolean).join(", ");
        return `${s.name} (${flags})\n  ${s.description}`;
      });
      return Promise.resolve({
        content: [{ type: "text", text: lines.join("\n") }],
        detail: skills,
      });
    },
  });

  return [skillCreate, skillUpdate, skillRemove, skillList];
}
