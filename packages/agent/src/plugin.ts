/**
 * Agents plugin (PLAN.md §10).
 *
 * Provides `ctx.agents`, assembles each step's system prompt from the session's
 * profile (so file edits apply live), applies the profile's permission rules
 * for the session's lifetime, and registers `/agent`.
 */

import { definePlugin, type Disposer } from "@cobble/kernel";
import type { PreStepPayload } from "@cobble/loop";
import { registerCommand } from "@cobble/core";
import { Agents, type AgentService, builtinProfilesDir } from "./loader.ts";
import { type ProfileInfo, templateProfile } from "./profile.ts";
import {
  assemblePrompt,
  BASE_TOOLS,
  environmentBlock,
  type ResolvedProfile,
  resolveProfile,
} from "./scope.ts";
import { clearAgentsMdCache, loadAgentsMd } from "./agents-md.ts";

declare module "@cobble/kernel" {
  interface Context {
    agents: AgentService & {
      /** Resolve a profile against what is registered right now (§10.2). */
      resolve(name: string): ResolvedProfile | undefined;
      /** Bind a session to a profile, applying its permission rules. */
      bind(sessionId: string, profileName: string): Disposer;
    };
  }
  interface Events {
    "agents/changed"(names: string[]): void;
  }
}

export interface AgentsConfig {
  builtinDir?: string;
  watch?: boolean;
  /** Skip copying built-ins into the user directory (tests). */
  installBuiltins?: boolean;
}

export const agentsPlugin = definePlugin<AgentsConfig | undefined>({
  name: "agents",
  inject: ["paths", "settings", "sessions", "tools", "commands", "permissions", "skills", "llm"],
  provide: ["agents"],
  apply: async (ctx, config) => {
    const agents = new Agents({
      dir: ctx.paths.agents,
      builtinDir: config?.builtinDir ?? builtinProfilesDir(),
      onChange: () => ctx.emit("agents/changed", agents.list().map((p) => p.name)),
    });

    if (config?.installBuiltins !== false) await agents.installBuiltins();
    await agents.scan();

    /** sessionId → the profile bound at creation (§10.2). */
    const bindings = new Map<string, { profile: string; dispose: Disposer }>();

    const resolve = (name: string): ResolvedProfile | undefined => {
      const info = agents.get(name);
      if (!info) return undefined;
      return resolveProfile({
        profile: info,
        promptBody: info.promptBody,
        availableTools: ctx.tools.list(),
        availableSkills: ctx.skills.list(),
        availableMcpServers: (ctx.get("mcp") as { list(): Array<{ name: string }> } | undefined)
          ?.list().map((s) => s.name) ?? [],
      });
    };

    const service = Object.assign(agents, {
      resolve,
      bind(sessionId: string, profileName: string): Disposer {
        bindings.get(sessionId)?.dispose();

        const resolved = resolve(profileName);
        if (!resolved) {
          ctx.logger.warn(`session ${sessionId} bound to unknown profile "${profileName}"`);
          return () => {};
        }

        // A profile restricts with rules, never by removing tools (§10.2).
        const disposers: Disposer[] = [];
        for (const rule of resolved.extraRules) {
          disposers.push(ctx.permissions.addRule(rule, "session"));
        }

        const dispose = () => {
          for (const d of disposers.reverse()) d();
          bindings.delete(sessionId);
        };
        bindings.set(sessionId, { profile: profileName, dispose });
        return dispose;
      },
    });

    ctx.provide("agents", service);
    ctx.effect(() => () => {
      for (const binding of [...bindings.values()]) binding.dispose();
      clearAgentsMdCache();
    }, "profile bindings");

    /** Sessions whose loaded instruction files have already been recorded. */
    const announcedAgentsMd = new Set<string>();
    ctx.on("session/deleted", (sessionId) => announcedAgentsMd.delete(sessionId));

    /**
     * Assemble the system prompt on every step, so an edit to `prompt.md` or an
     * `AGENTS.md` shows up in the very next request (§10.1, §10.3).
     */
    ctx.on(
      "loop/pre-step",
      (async (
        payload: PreStepPayload,
        next: (p?: PreStepPayload) => Promise<PreStepPayload>,
      ) => {
        const sessionId = payload.sessionId;
        if (!sessionId) return await next(payload);

        const info = await ctx.sessions.info(sessionId);
        const profileName = bindings.get(sessionId)?.profile ?? info?.profile;
        if (!profileName) return await next(payload);

        const resolved = resolve(profileName);
        if (!resolved) return await next(payload);

        const cwd = info?.cwd ?? ctx.paths.workspace;
        const agentsMd = resolved.agentsMd
          ? await loadAgentsMd({
            cwd,
            home: homeDir(),
            globalDir: ctx.paths.home,
          })
          : { text: "", files: [], truncated: false };

        const prompt = assemblePrompt({
          promptBody: resolved.promptBody,
          environment: environmentBlock({ cwd, profileName: resolved.name }),
          agentsMd: agentsMd.text,
        });

        // Record which instruction files were loaded, once per session (§10.3).
        if (agentsMd.files.length > 0 && !announcedAgentsMd.has(sessionId)) {
          announcedAgentsMd.add(sessionId);
          await ctx.sessions.append(sessionId, {
            type: "info",
            level: "info",
            text: `Project instructions loaded from: ${agentsMd.files.join(", ")}`,
          });
        }

        const messages = payload.request.messages.map((message, index) =>
          index === 0 && message.role === "system"
            ? { ...message, content: [{ type: "text" as const, text: prompt }] }
            : message
        );

        // Scope the request's tools to the profile's resolved set.
        const allowed = new Set(resolved.toolNames);
        const tools = payload.request.tools?.filter((t) => allowed.has(t.name));

        return await next({
          ...payload,
          request: {
            ...payload.request,
            messages,
            tools,
            reasoning: payload.request.reasoning ?? { effort: resolved.reasoning },
          },
        });
      }) as never,
    );

    registerCommand(ctx, {
      name: "agent",
      description: "Manage agent profiles",
      subcommands: [
        {
          name: "list",
          description: "List profiles",
          run: ({ ctx: scoped }) => {
            const lines = scoped.agents.list().map((p) => {
              const flags = [
                p.builtin ? "builtin" : "custom",
                p.warnings.length ? `${p.warnings.length} warning(s)` : "",
              ].filter(Boolean).join(", ");
              const isDefault = scoped.settings.get().defaultProfile === p.name ? " *" : "  ";
              return `${isDefault}${p.name.padEnd(12)} ${p.description}  (${flags})`;
            });
            for (const bad of scoped.agents.invalid()) {
              lines.push(`  ${bad.name.padEnd(12)} INVALID — ${bad.error}`);
            }
            return Promise.resolve({
              kind: "message",
              text: lines.join("\n") || "No profiles.",
            });
          },
        },
        {
          name: "use",
          description: "Set the profile new sessions start with",
          args: [{
            name: "name",
            description: "Profile name",
            required: true,
            complete: (_p, scoped) => Promise.resolve(scoped.agents.list().map((p) => p.name)),
          }],
          run: async ({ args, ctx: scoped }) => {
            const name = args[0]!;
            if (!scoped.agents.get(name)) {
              return { kind: "message", text: `No profile named "${name}".` };
            }
            await scoped.settings.update({ defaultProfile: name });
            return { kind: "message", text: `Default profile ${name}` };
          },
        },
        {
          name: "show",
          description: "Show a profile's resolved capabilities",
          args: [{ name: "name", description: "Profile name", required: true }],
          run: ({ args, ctx: scoped }) => {
            const resolved = scoped.agents.resolve(args[0]!);
            const info = scoped.agents.get(args[0]!);
            if (!resolved || !info) {
              return Promise.resolve({ kind: "message", text: `No profile named "${args[0]}".` });
            }
            const optional = resolved.toolNames.filter((t) => !BASE_TOOLS.includes(t));
            return Promise.resolve({
              kind: "message",
              text: [
                `${resolved.name} — ${resolved.description}`,
                `Model ${resolved.model.provider}/${resolved.model.model} · reasoning ${resolved.reasoning}`,
                `Always available: ${BASE_TOOLS.join(", ")}`,
                `Also: ${optional.join(", ") || "(none)"}`,
                `Skills: ${resolved.skillNames.join(", ") || "(none)"}`,
                `MCP: ${resolved.mcpServers.join(", ") || "(none)"}`,
                resolved.extraRules.length
                  ? `Rules: ${
                    resolved.extraRules.map((r) =>
                      `${r.action} ${r.tool}${r.specifier ? ` ${r.specifier}` : ""}`
                    ).join("; ")
                  }`
                  : "Rules: (none)",
                ...info.warnings.map((w) => `Warning: ${w}`),
              ].join("\n"),
            });
          },
        },
        {
          name: "new",
          description: "Create a profile from the template",
          args: [{ name: "name", description: "Profile name", required: true }],
          run: async ({ args, ctx: scoped }) => {
            const name = args[0]!;
            if (scoped.agents.get(name)) {
              return { kind: "message", text: `"${name}" already exists.` };
            }
            const model = scoped.settings.get().defaultProfile
              ? scoped.agents.get(scoped.settings.get().defaultProfile)?.model
              : undefined;
            const fallback = model ?? scoped.llm.catalog.list()[0]?.ref;
            if (!fallback) {
              return { kind: "message", text: "No models are configured yet." };
            }
            const info = await scoped.agents.create(
              templateProfile(name, fallback),
              `You are Cobble, acting as ${name}.\n\nDescribe how this role should work.`,
            );
            return { kind: "message", text: `Created ${info.dir}` };
          },
        },
        {
          name: "edit",
          description: "Open a profile in the agents manager",
          args: [{ name: "name", description: "Profile name", required: true }],
          run: ({ args }) =>
            Promise.resolve({ kind: "ui", view: "agents", props: { name: args[0] } }),
        },
        {
          name: "remove",
          description: "Delete a profile",
          args: [{ name: "name", description: "Profile name", required: true }],
          run: async ({ args, ctx: scoped }) => {
            const removed = await scoped.agents.remove(args[0]!);
            return {
              kind: "message",
              text: removed ? `Removed ${args[0]}` : `No profile named "${args[0]}".`,
            };
          },
        },
        {
          name: "reload",
          description: "Re-read the agents directory",
          run: async ({ ctx: scoped }) => {
            clearAgentsMdCache();
            const all = await scoped.agents.scan();
            return { kind: "message", text: `${all.length} profile(s)` };
          },
        },
      ],
    });

    if (config?.watch !== false) {
      ctx.effect(() => {
        let watcher: Deno.FsWatcher;
        try {
          watcher = Deno.watchFs(ctx.paths.agents);
        } catch {
          return () => {};
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        (async () => {
          for await (const _event of watcher) {
            clearTimeout(timer);
            timer = setTimeout(() => {
              void agents.scan().catch((error) => ctx.logger.warn("profile rescan failed", error));
            }, 150);
          }
        })().catch(() => {/* closed during teardown */});
        return () => {
          clearTimeout(timer);
          watcher.close();
        };
      }, "agents watcher");
    }
  },
});

function homeDir(): string {
  try {
    return Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE") ?? "/";
  } catch {
    return "/";
  }
}

export type { ProfileInfo };
