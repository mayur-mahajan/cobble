/**
 * Skills plugin (PLAN.md §9.3).
 *
 * Provides `ctx.skills`, injects the `<available-skills>` block into every
 * step's system prompt, registers the `skill` tool and the authoring tools, and
 * registers one `/name` command per user-invocable skill — re-registering as the
 * set changes on disk.
 */

import { fromFileUrl } from "@std/path";
import { definePlugin, type Disposer } from "@cobble/kernel";
import { type PreStepPayload, registerTools } from "@cobble/loop";
import { registerCommand } from "@cobble/core";
import type { CommandSpec } from "@cobble/core";
import { availableSkillsBlock, Skills, type SkillService } from "./loader.ts";
import type { SkillMeta } from "./format.ts";
import { createSkillTool, skillPromptParts, SkillScope } from "./invoke.ts";
import { createSkillAuthoringTools } from "./authoring.ts";
import { skillTemplate } from "./format.ts";

declare module "@cobble/kernel" {
  interface Context {
    skills: SkillService;
  }
  interface Events {
    "skills/changed"(names: string[]): void;
  }
}

export interface SkillsConfig {
  /** Override the built-in directory (tests). */
  builtinDir?: string;
  /** Skip the filesystem watcher. */
  watch?: boolean;
}

/** Where the shipped skills live, relative to this module. */
export function builtinSkillsDir(): string {
  return fromFileUrl(new URL("../builtin", import.meta.url));
}

export const skillsPlugin = definePlugin<SkillsConfig | undefined>({
  name: "skills",
  inject: ["paths", "tools", "commands", "permissions"],
  provide: ["skills"],
  apply: async (ctx, config) => {
    // `syncCommands` is defined below; the loader only calls it after a scan.
    const skills = new Skills({
      builtin: config?.builtinDir ?? builtinSkillsDir(),
      user: ctx.paths.skills,
    }, () => syncCommands());
    ctx.provide("skills", skills);

    const scope = new SkillScope(ctx);
    ctx.effect(() => () => scope.dispose(), "skill scopes");
    ctx.on("loop/turn-end", (turnId) => scope.onTurnEnd(turnId));

    registerTools(ctx, [
      createSkillTool(skills, scope),
      ...createSkillAuthoringTools({ skills, permissions: ctx.permissions }),
    ]);

    // Discovery: one line per model-invocable skill, rebuilt every step so a
    // skill authored mid-turn is visible on the next one (§9.3).
    ctx.on(
      "loop/pre-step",
      (async (
        payload: PreStepPayload,
        next: (p?: PreStepPayload) => Promise<PreStepPayload>,
      ) => {
        const block = availableSkillsBlock(skills.list());
        if (!block) return await next(payload);

        const messages = payload.request.messages.map((message) =>
          message.role === "system"
            ? {
              ...message,
              content: [...message.content, { type: "text" as const, text: `\n\n${block}` }],
            }
            : message
        );
        return await next({ ...payload, request: { ...payload.request, messages } });
      }) as never,
    );

    /**
     * One `/name` command per user-invocable skill. Reconciled incrementally:
     * re-registering the unchanged ones on every scan would churn the registry
     * and log a spurious "replaced" warning for each.
     */
    const perSkill = new Map<string, { signature: string; dispose: Disposer }>();

    const commandFor = (meta: SkillMeta): CommandSpec => ({
      name: meta.name,
      description: meta.description,
      argumentHint: meta.argumentHint,
      args: [{ name: "args", description: meta.argumentHint ?? "Arguments", variadic: true }],
      run: ({ args, ctx: scoped }) => {
        const body = scoped.skills.readBody(meta.name);
        if (body === undefined) {
          return Promise.resolve({
            kind: "message" as const,
            text: `"${meta.name}" is no longer installed.`,
          });
        }
        return Promise.resolve({
          kind: "prompt" as const,
          parts: skillPromptParts(meta, body, args.join(" ")),
        });
      },
    });

    const syncCommands = () => {
      const wanted = skills.list().filter((meta) => meta.userInvocable);
      const seen = new Set<string>();

      for (const meta of wanted) {
        seen.add(meta.name);
        const signature = `${meta.description}|${meta.argumentHint ?? ""}|${meta.dir}`;
        const existing = perSkill.get(meta.name);
        if (existing?.signature === signature) continue;
        existing?.dispose();
        perSkill.set(meta.name, {
          signature,
          dispose: registerCommand(ctx, commandFor(meta)),
        });
      }

      for (const [name, entry] of perSkill) {
        if (seen.has(name)) continue;
        entry.dispose();
        perSkill.delete(name);
      }

      ctx.emit("skills/changed", skills.list().map((s) => s.name));
    };

    registerCommand(ctx, {
      name: "skill",
      description: "Manage skills",
      subcommands: [
        {
          name: "list",
          description: "List installed skills",
          run: ({ ctx: scoped }) => {
            const all = scoped.skills.list();
            const problems = scoped.skills.problems();
            const lines = all.map((s) =>
              `${s.source.padEnd(8)} ${s.name.padEnd(20)} ${s.description}`
            );
            for (const problem of problems) {
              lines.push(`invalid  ${problem.path} — ${problem.message}`);
            }
            return Promise.resolve({
              kind: "message",
              text: lines.join("\n") || "No skills installed.",
            });
          },
        },
        {
          name: "show",
          description: "Print a skill's instructions",
          args: [{
            name: "name",
            description: "Skill name",
            required: true,
            complete: (_p, scoped) => Promise.resolve(scoped.skills.list().map((s) => s.name)),
          }],
          run: ({ args, ctx: scoped }) => {
            const meta = scoped.skills.get(args[0]!);
            const body = scoped.skills.readBody(args[0]!);
            if (!meta || body === undefined) {
              return Promise.resolve({ kind: "message", text: `No skill named ${args[0]}.` });
            }
            return Promise.resolve({
              kind: "message",
              text: `${meta.path}\n\n${body}`,
            });
          },
        },
        {
          name: "new",
          description: "Scaffold a skill from the template",
          args: [{ name: "name", description: "Skill name", required: true }],
          run: async ({ args, ctx: scoped }) => {
            const name = args[0]!;
            if (scoped.skills.get(name)) {
              return { kind: "message", text: `"${name}" already exists.` };
            }
            const template = skillTemplate(name);
            const body = template.split("---").slice(2).join("---").trim();
            const meta = await scoped.skills.create({
              name,
              description:
                `What ${name} does and when to use it — this line is what the model sees.`,
              instructions: body,
              argumentHint: "[topic]",
            });
            return { kind: "message", text: `Created ${meta.path}` };
          },
        },
        {
          name: "remove",
          description: "Delete a skill",
          args: [{ name: "name", description: "Skill name", required: true }],
          run: async ({ args, ctx: scoped }) => {
            try {
              const removed = await scoped.skills.remove(args[0]!);
              return {
                kind: "message",
                text: removed ? `Removed ${args[0]}` : `No skill named ${args[0]}.`,
              };
            } catch (error) {
              return {
                kind: "message",
                text: error instanceof Error ? error.message : String(error),
              };
            }
          },
        },
        {
          name: "reload",
          description: "Re-scan the skill directories",
          run: async ({ ctx: scoped }) => {
            const all = await scoped.skills.scan();
            return { kind: "message", text: `${all.length} skill${all.length === 1 ? "" : "s"}` };
          },
        },
      ],
    });

    await skills.scan();
    ctx.effect(() => () => {
      for (const entry of perSkill.values()) entry.dispose();
      perSkill.clear();
    }, "skill commands");

    if (config?.watch !== false) {
      ctx.effect(() => {
        let watcher: Deno.FsWatcher;
        try {
          watcher = Deno.watchFs(ctx.paths.skills);
        } catch {
          return () => {};
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        (async () => {
          for await (const _event of watcher) {
            clearTimeout(timer);
            timer = setTimeout(() => {
              void skills.scan().catch((error) => ctx.logger.warn("skill rescan failed", error));
            }, 150);
          }
        })().catch(() => {/* closed during teardown */});
        return () => {
          clearTimeout(timer);
          watcher.close();
        };
      }, "skills watcher");
    }
  },
});
