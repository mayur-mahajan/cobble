/**
 * Command registry plugin and the built-in commands (PLAN.md §8.2).
 *
 * `/compact` is registered by the compaction plugin, and `/skill`, `/agent`,
 * `/mcp`, `/cron`, `/extension` by their own plugins — each capability owns its
 * command, per the §16 checklist.
 */

import { type Context, definePlugin, type Disposer } from "@cobble/kernel";
import { availableModels } from "@cobble/ai";
import { type CommandOutcome, Commands, type CommandService, type CommandSpec } from "./service.ts";
import { describeRule } from "../permissions/rules.ts";
import type { PermissionRule } from "../settings.ts";

/**
 * Stamp the registering plugin's context onto a spec and every subcommand, so a
 * command always runs against the services its own plugin declared — the
 * registry's context cannot see them.
 */
function withOwner(spec: CommandSpec, ctx: Context): CommandSpec {
  return {
    ...spec,
    ownerCtx: ctx,
    subcommands: spec.subcommands?.map((sub) => withOwner(sub, ctx)),
  };
}

/** Register a command as a tracked effect of the caller's fiber. */
export function registerCommand(ctx: Context, spec: CommandSpec): Disposer {
  return ctx.effect(
    () => ctx.commands.register(withOwner(spec, ctx)),
    `command /${spec.name}`,
  );
}

export function registerCommands(ctx: Context, specs: CommandSpec[]): Disposer {
  return ctx.effect(function* () {
    for (const spec of specs) yield ctx.commands.register(withOwner(spec, ctx));
  }, `commands ${specs.map((s) => s.name).join(",")}`);
}

const message = (text: string): CommandOutcome => ({ kind: "message", text });

function helpCommand(commands: CommandService): CommandSpec {
  return {
    name: "help",
    description: "List commands",
    args: [{ name: "command", description: "Show detail for one command" }],
    run: ({ args }) => {
      const [name] = args;
      if (name) {
        const spec = commands.get(name.replace(/^\//, ""));
        if (!spec) return Promise.resolve(message(`No command named /${name}.`));
        const lines = [`/${spec.name} — ${spec.description}`];
        for (const sub of spec.subcommands ?? []) {
          lines.push(`  ${sub.name.padEnd(12)} ${sub.description}`);
        }
        for (const arg of spec.args ?? []) {
          lines.push(`  <${arg.name}>${arg.required ? "" : " (optional)"}  ${arg.description}`);
        }
        return Promise.resolve(message(lines.join("\n")));
      }

      const lines = commands.list().map((spec) => {
        const subs = spec.subcommands?.length
          ? ` (${spec.subcommands.map((s) => s.name).join(" | ")})`
          : "";
        return `/${spec.name}${subs}\n  ${spec.description}`;
      });
      return Promise.resolve(message(lines.join("\n")));
    },
  };
}

const modelCommand: CommandSpec = {
  name: "model",
  description: "Show or change the model for this session",
  argumentHint: "[provider/model]",
  args: [{
    name: "model",
    description: "provider/model, e.g. anthropic/claude-sonnet-5",
    // Only models whose provider is configured: completing to a model that
    // cannot run is a suggestion that ends in an auth error.
    complete: async (_prefix, ctx) => {
      const credentials = await ctx.get("credentials")?.list() ?? [];
      const compat = ctx.get("settings")?.get().providers.compat ?? [];
      return availableModels(ctx.llm.catalog, {
        credentials,
        compat,
        registered: ctx.llm.listProviders(),
      })
        .map((m) => `${m.ref.provider}/${m.ref.model}`);
    },
  }],
  run: async ({ args, flags, sessionId, ctx }) => {
    const projection = await ctx.sessions.project(sessionId);

    if (args.length === 0) {
      const current = projection.model;
      const label = current ? `${current.provider}/${current.model}` : "(none)";
      const info = current ? ctx.llm.catalog.get(current) : undefined;
      const detail = info
        ? ` · ${info.displayName} · ${info.contextWindow.toLocaleString()} token context`
        : "";
      return message(`Model ${label}${detail}`);
    }

    const [provider, ...rest] = args[0]!.split("/");
    const model = rest.join("/");
    if (!provider || !model) {
      return message("Use provider/model, e.g. anthropic/claude-sonnet-5");
    }
    const ref = { provider, model };
    if (!ctx.llm.catalog.get(ref)) {
      return message(
        `Unknown model ${args[0]}. Run /model with no argument to see the current one.`,
      );
    }

    const reasoning = typeof flags.reasoning === "string"
      ? flags.reasoning as "off" | "low" | "medium" | "high"
      : undefined;

    await ctx.sessions.append(sessionId, { type: "model-change", model: ref, reasoning });
    return message(`Model ${provider}/${model}${reasoning ? ` · reasoning ${reasoning}` : ""}`);
  },
};

const costCommand: CommandSpec = {
  name: "cost",
  description: "Show token usage and spend for this session",
  run: async ({ sessionId, ctx }) => {
    const { usage, totalCost, model, messages } = await ctx.sessions.project(sessionId);
    const window = model ? ctx.llm.catalog.contextWindow(model) : undefined;
    const used = usage.inputTokens + usage.cachedInputTokens;
    const ratio = window ? Math.round((used / window) * 100) : undefined;

    return message(
      [
        `Spend $${totalCost.total.toFixed(4)}${
          totalCost.costUnknown ? " (partial — unpriced model)" : ""
        }`,
        `In ${usage.inputTokens.toLocaleString()} · cached ${usage.cachedInputTokens.toLocaleString()} · out ${usage.outputTokens.toLocaleString()}`,
        ratio !== undefined ? `Context ${ratio}%` : "",
        `Messages ${messages.length}`,
      ].filter(Boolean).join("\n"),
    );
  },
};

const sessionCommand: CommandSpec = {
  name: "session",
  description: "Manage sessions",
  subcommands: [
    {
      name: "list",
      description: "List recent sessions",
      run: async ({ ctx }) => {
        const sessions = await ctx.sessions.list({ limit: 20 });
        if (sessions.length === 0) return message("No sessions yet.");
        return message(
          sessions.map((s) =>
            `${s.id.slice(-8)}  ${s.profile.padEnd(9)} $${
              s.cost.total.toFixed(4).padStart(8)
            }  ${s.title}`
          ).join("\n"),
        );
      },
    },
    {
      name: "new",
      description: "Start a session",
      args: [{ name: "profile", description: "Profile name" }],
      run: async ({ args, ctx }) => {
        const profile = args[0] ?? ctx.settings.get().defaultProfile;
        const model = ctx.llm.catalog.list()[0]?.ref;
        if (!model) return message("No models are configured. Open settings to add a provider.");
        const info = await ctx.sessions.create({ profile, model });
        return { kind: "ui", view: "session", props: { sessionId: info.id } };
      },
    },
    {
      name: "resume",
      description: "Open an existing session",
      args: [{ name: "id", description: "Session id", required: true }],
      run: async ({ args, ctx }) => {
        const id = args[0]!;
        const info = await ctx.sessions.info(id);
        if (!info) return message(`No session ${id}.`);
        return { kind: "ui", view: "session", props: { sessionId: id } };
      },
    },
    {
      name: "delete",
      description: "Delete a session and its log",
      args: [{ name: "id", description: "Session id", required: true }],
      run: async ({ args, ctx }) => {
        await ctx.sessions.delete(args[0]!);
        return message(`Deleted ${args[0]}`);
      },
    },
    {
      name: "branch",
      description: "Rewind to a record and continue from there",
      args: [{ name: "recordId", description: "Record id to branch from", required: true }],
      run: async ({ args, sessionId, ctx }) => {
        const records = await ctx.sessions.read(sessionId);
        const target = records.find((r) => r.id === args[0] || r.id.endsWith(args[0]!));
        if (!target) return message(`No record ${args[0]} in this session.`);
        await ctx.sessions.setTip(sessionId, target.id);
        return message(`Branched from ${target.type} ${target.id.slice(-8)}`);
      },
    },
    {
      name: "reindex",
      description: "Rebuild the session index from the log files",
      run: async ({ ctx }) => {
        const count = await ctx.sessions.reindex();
        return message(`Reindexed ${count} session${count === 1 ? "" : "s"}`);
      },
    },
  ],
};

const permissionsCommand: CommandSpec = {
  name: "permissions",
  description: "Inspect and change permission rules",
  subcommands: [
    {
      name: "list",
      description: "Show the current mode and rules",
      run: ({ ctx }) => {
        const rules = ctx.permissions.rules();
        const lines = [`Mode ${ctx.permissions.mode()}`];
        if (rules.length === 0) lines.push("No rules.");
        else {
          for (const rule of rules) {
            lines.push(
              `  ${rule.action.padEnd(5)} ${rule.tool}${
                rule.specifier ? ` ${rule.specifier}` : ""
              }`,
            );
          }
        }
        return Promise.resolve(message(lines.join("\n")));
      },
    },
    {
      name: "add",
      description: "Add a rule",
      args: [
        { name: "action", description: "allow | deny | ask", required: true },
        { name: "tool", description: "Tool name or glob", required: true },
        { name: "specifier", description: "Glob over the tool's specifier" },
      ],
      run: async ({ args, ctx }) => {
        const [action, tool, specifier] = args;
        if (action !== "allow" && action !== "deny" && action !== "ask") {
          return message("Action must be allow, deny, or ask.");
        }
        const rule: PermissionRule = { tool: tool!, specifier, action };
        const current = ctx.settings.get().permissions.rules;
        await ctx.settings.update({ permissions: { rules: [...current, rule] } });
        return message(`Added ${describeRule(rule)}`);
      },
    },
    {
      name: "remove",
      description: "Remove a rule by its index in /permissions list",
      args: [{ name: "index", description: "1-based index", required: true }],
      run: async ({ args, ctx }) => {
        const index = Number(args[0]) - 1;
        const current = ctx.settings.get().permissions.rules;
        if (!Number.isInteger(index) || index < 0 || index >= current.length) {
          return message(`Index must be between 1 and ${current.length}.`);
        }
        const next = current.filter((_, i) => i !== index);
        await ctx.settings.update({ permissions: { rules: next } });
        return message(`Removed ${describeRule(current[index]!)}`);
      },
    },
    {
      name: "mode",
      description: "Set the permission mode",
      args: [{ name: "mode", description: "ask | acceptEdits | readOnly", required: true }],
      run: async ({ args, ctx }) => {
        const mode = args[0];
        if (mode !== "ask" && mode !== "acceptEdits" && mode !== "readOnly") {
          return message("Mode must be ask, acceptEdits, or readOnly.");
        }
        await ctx.settings.update({ permissions: { mode } });
        return message(`Mode ${mode}`);
      },
    },
  ],
};

export const commandsPlugin = definePlugin({
  name: "commands",
  inject: ["settings", "sessions", "permissions", "llm"],
  provide: ["commands"],
  apply: (ctx) => {
    const commands = new Commands(ctx);
    ctx.provide("commands", commands);

    registerCommands(ctx, [
      helpCommand(commands),
      modelCommand,
      costCommand,
      sessionCommand,
      permissionsCommand,
    ]);
  },
});
