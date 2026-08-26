/**
 * MCP plugin (PLAN.md §8.6).
 *
 * Provides `ctx.mcp`, connects the servers in `mcp.json`, bridges their tools
 * and prompts into the registries, and registers `/mcp`. Every bridge is a
 * tracked effect, so a disconnect or a config change unregisters cleanly.
 */

import { definePlugin, type Disposer } from "@cobble/kernel";
import { McpConnection, type McpPrompt, type McpTool, type ServerStatus } from "./client.ts";
import { readMcpConfig, type ServerConfig, writeMcpConfig } from "./config.ts";
import { bridgePrompt, bridgeTool, mcpToolName } from "./tools-bridge.ts";
import { McpTokenStore } from "./oauth.ts";
import { registerCommand } from "../commands/plugin.ts";

export interface McpServerInfo {
  name: string;
  status: ServerStatus;
  tools: string[];
  prompts: string[];
  config: ServerConfig;
}

export interface McpService {
  list(): McpServerInfo[];
  get(name: string): McpServerInfo | undefined;
  /** Re-read mcp.json and reconcile connections. */
  reload(): Promise<void>;
  add(name: string, config: ServerConfig): Promise<void>;
  remove(name: string): Promise<void>;
  setEnabled(name: string, enabled: boolean): Promise<void>;
  /** Tool names this server currently contributes, for profile scoping (§10.2). */
  toolsFor(name: string): string[];
}

declare module "@cobble/kernel" {
  interface Context {
    mcp: McpService;
  }
  interface Events {
    "mcp/status"(name: string, status: ServerStatus): void;
    "mcp/changed"(): void;
  }
}

export interface McpConfigOverride {
  /** Path to mcp.json; defaults to `ctx.paths.mcpFile`. */
  configPath?: string;
  /** Skip connecting on boot (tests connect explicitly). */
  autoConnect?: boolean;
}

interface Entry {
  connection: McpConnection;
  config: ServerConfig;
  tools: string[];
  prompts: string[];
  status: ServerStatus;
  /** Disposers for the tool/command registrations from the last listing. */
  registrations: Disposer[];
}

export const mcpPlugin = definePlugin<McpConfigOverride | undefined>({
  name: "mcp",
  inject: ["paths", "tools", "commands", "credentials"],
  provide: ["mcp"],
  apply: async (ctx, config) => {
    const configPath = config?.configPath ?? ctx.paths.mcpFile;
    const entries = new Map<string, Entry>();

    const clearRegistrations = (entry: Entry) => {
      for (const dispose of entry.registrations.reverse()) dispose();
      entry.registrations = [];
    };

    const service: McpService = {
      list: () =>
        [...entries.entries()]
          .map(([name, e]) => ({
            name,
            status: e.status,
            tools: e.tools,
            prompts: e.prompts,
            config: e.config,
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),

      get: (name) => service.list().find((s) => s.name === name),

      toolsFor: (name) => entries.get(name)?.tools ?? [],

      reload: () => reconcile(),

      add: async (name, serverConfig) => {
        const current = await readMcpConfig(configPath);
        current.mcpServers[name] = serverConfig;
        await writeMcpConfig(configPath, current);
        await reconcile();
      },

      remove: async (name) => {
        const current = await readMcpConfig(configPath);
        delete current.mcpServers[name];
        await writeMcpConfig(configPath, current);
        await reconcile();
      },

      setEnabled: async (name, enabled) => {
        const current = await readMcpConfig(configPath);
        const server = current.mcpServers[name];
        if (!server) return;
        current.mcpServers[name] = { ...server, enabled };
        await writeMcpConfig(configPath, current);
        await reconcile();
      },
    };

    ctx.provide("mcp", service);

    const onTools = (name: string, tools: McpTool[]) => {
      const entry = entries.get(name);
      if (!entry) return;
      clearRegistrations(entry);
      entry.tools = tools.map((t) => mcpToolName(name, t.name));
      for (const tool of tools) {
        entry.registrations.push(ctx.tools.register(bridgeTool(entry.connection, tool)));
      }
      ctx.emit("mcp/changed");
    };

    const onPrompts = (name: string, prompts: McpPrompt[]) => {
      const entry = entries.get(name);
      if (!entry) return;
      entry.prompts = prompts.map((p) => `mcp:${name}:${p.name}`);
      for (const prompt of prompts) {
        entry.registrations.push(ctx.commands.register(bridgePrompt(entry.connection, prompt)));
      }
      ctx.emit("mcp/changed");
    };

    const onStatus = (name: string, status: ServerStatus) => {
      const entry = entries.get(name);
      if (entry) {
        entry.status = status;
        // A server that dropped should not keep advertising its tools.
        if (status.state !== "connected") {
          clearRegistrations(entry);
          entry.tools = [];
          entry.prompts = [];
        }
      }
      ctx.emit("mcp/status", name, status);
    };

    const disconnect = async (name: string) => {
      const entry = entries.get(name);
      if (!entry) return;
      clearRegistrations(entry);
      await entry.connection.close();
      entries.delete(name);
    };

    /** Bring live connections in line with the config file. */
    const reconcile = async (): Promise<void> => {
      const file = await readMcpConfig(configPath);
      const wanted = new Set(Object.keys(file.mcpServers));

      for (const name of [...entries.keys()]) {
        if (!wanted.has(name)) await disconnect(name);
      }

      for (const [name, serverConfig] of Object.entries(file.mcpServers)) {
        const existing = entries.get(name);
        if (existing && JSON.stringify(existing.config) === JSON.stringify(serverConfig)) continue;
        if (existing) await disconnect(name);

        const connection = new McpConnection(
          name,
          serverConfig,
          {
            onStatus,
            onTools,
            onPrompts,
            log: (message, error) =>
              error ? ctx.logger.warn(message, error) : ctx.logger.info(message),
          },
          new McpTokenStore(ctx.credentials, name),
        );

        entries.set(name, {
          connection,
          config: serverConfig,
          tools: [],
          prompts: [],
          status: serverConfig.enabled === false ? { state: "disabled" } : { state: "connecting" },
          registrations: [],
        });

        if (config?.autoConnect !== false) await connection.connect();
      }

      ctx.emit("mcp/changed");
    };

    ctx.effect(() => async () => {
      for (const name of [...entries.keys()]) await disconnect(name);
    }, "mcp connections");

    registerCommand(ctx, {
      name: "mcp",
      description: "Manage MCP servers",
      subcommands: [
        {
          name: "list",
          description: "Show configured servers and their status",
          run: ({ ctx: scoped }) => {
            const servers = scoped.mcp.list();
            if (servers.length === 0) {
              return Promise.resolve({ kind: "message", text: "No MCP servers configured." });
            }
            return Promise.resolve({
              kind: "message",
              text: servers.map((s) => {
                const detail = s.status.state === "connected"
                  ? `${s.status.toolCount} tools, ${s.status.promptCount} prompts`
                  : s.status.state === "failed"
                  ? s.status.reason
                  : "";
                return `${s.status.state.padEnd(10)} ${s.name.padEnd(16)} ${detail}`;
              }).join("\n"),
            });
          },
        },
        {
          name: "add",
          description: "Add a server (a URL for HTTP, or a command for stdio)",
          args: [
            { name: "name", description: "Server name", required: true },
            {
              name: "target",
              description: "https://… or a command with its arguments",
              required: true,
            },
          ],
          run: async ({ args, ctx: scoped }) => {
            const [name, ...rest] = args;
            const target = rest.join(" ");
            const serverConfig: ServerConfig = /^https?:\/\//.test(target)
              ? { type: "http", url: target, headers: {}, enabled: true }
              : {
                command: rest[0]!,
                args: rest.slice(1),
                env: {},
                enabled: true,
              };
            await scoped.mcp.add(name!, serverConfig);
            const info = scoped.mcp.get(name!);
            return {
              kind: "message",
              text: `Added ${name} · ${info?.status.state ?? "connecting"}`,
            };
          },
        },
        {
          name: "remove",
          description: "Remove a server",
          args: [{
            name: "name",
            description: "Server name",
            required: true,
            complete: (_p, scoped) => Promise.resolve(scoped.mcp.list().map((s) => s.name)),
          }],
          run: async ({ args, ctx: scoped }) => {
            await scoped.mcp.remove(args[0]!);
            return { kind: "message", text: `Removed ${args[0]}` };
          },
        },
        {
          name: "enable",
          description: "Enable a server",
          args: [{ name: "name", description: "Server name", required: true }],
          run: async ({ args, ctx: scoped }) => {
            await scoped.mcp.setEnabled(args[0]!, true);
            return { kind: "message", text: `Enabled ${args[0]}` };
          },
        },
        {
          name: "disable",
          description: "Disable a server",
          args: [{ name: "name", description: "Server name", required: true }],
          run: async ({ args, ctx: scoped }) => {
            await scoped.mcp.setEnabled(args[0]!, false);
            return { kind: "message", text: `Disabled ${args[0]}` };
          },
        },
        {
          name: "reload",
          description: "Re-read mcp.json and reconnect",
          run: async ({ ctx: scoped }) => {
            await scoped.mcp.reload();
            return { kind: "message", text: `Reloaded ${scoped.mcp.list().length} server(s)` };
          },
        },
      ],
    });

    await reconcile();
  },
});

export { mcpToolName };
