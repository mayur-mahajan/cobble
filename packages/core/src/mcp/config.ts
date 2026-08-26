/**
 * MCP server configuration (PLAN.md §8.6).
 *
 * `~/.cobble/mcp.json` uses the same shape as Claude Code's, so an existing file
 * can be copied across unchanged.
 */

import { z } from "zod";
import { writeJsonAtomic } from "../settings.ts";

export const StdioServerSchema = z.object({
  type: z.literal("stdio").optional(),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  cwd: z.string().optional(),
  enabled: z.boolean().default(true),
});

export const HttpServerSchema = z.object({
  type: z.literal("http"),
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()).default({}),
  enabled: z.boolean().default(true),
});

export const ServerConfigSchema = z.union([HttpServerSchema, StdioServerSchema]);
export type ServerConfig = z.infer<typeof ServerConfigSchema>;

export const McpConfigSchema = z.object({
  mcpServers: z.record(z.string(), ServerConfigSchema).default({}),
});

export type McpConfig = z.infer<typeof McpConfigSchema>;

export function isHttpServer(config: ServerConfig): config is z.infer<typeof HttpServerSchema> {
  return "url" in config;
}

/** Expand `${VAR}` from the environment; an unset variable becomes empty. */
export function expandEnv(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    try {
      return Deno.env.get(name) ?? "";
    } catch {
      return "";
    }
  });
}

export function expandConfig(config: ServerConfig): ServerConfig {
  if (isHttpServer(config)) {
    return {
      ...config,
      url: expandEnv(config.url),
      headers: Object.fromEntries(
        Object.entries(config.headers).map(([k, v]) => [k, expandEnv(v)]),
      ),
    };
  }
  return {
    ...config,
    command: expandEnv(config.command),
    args: config.args.map(expandEnv),
    env: Object.fromEntries(Object.entries(config.env).map(([k, v]) => [k, expandEnv(v)])),
  };
}

export async function readMcpConfig(path: string): Promise<McpConfig> {
  try {
    return McpConfigSchema.parse(JSON.parse(await Deno.readTextFile(path)));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return { mcpServers: {} };
    throw error;
  }
}

export async function writeMcpConfig(path: string, config: McpConfig): Promise<void> {
  await writeJsonAtomic(path, McpConfigSchema.parse(config));
}
