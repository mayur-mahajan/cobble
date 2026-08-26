/**
 * `ctx.paths` (PLAN.md §7.1).
 *
 * Resolves `COBBLE_HOME` (default `~/.cobble`) and creates directories on first
 * access. Has no dependencies, so it is the first plugin in every bundle.
 */

import { join } from "@std/path";
import { definePlugin } from "@cobble/kernel";

export interface Paths {
  readonly home: string;
  readonly sessions: string;
  readonly skills: string;
  readonly extensions: string;
  readonly agents: string;
  readonly logs: string;
  /** Deno KV database file. */
  readonly kv: string;
  readonly settingsFile: string;
  readonly credentialsFile: string;
  readonly mcpFile: string;
  /** Global `AGENTS.md` (§10.3). */
  readonly agentsMdFile: string;
  /** Default working directory for new sessions (§7.2). */
  readonly workspace: string;
  /** Create every directory this service names. Idempotent. */
  ensure(): Promise<void>;
}

declare module "@cobble/kernel" {
  interface Context {
    paths: Paths;
  }
}

function homeDir(): string {
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE");
  if (!home) throw new Error("cannot determine the user home directory");
  return home;
}

export function resolvePaths(overrideHome?: string): Paths {
  const home = overrideHome ?? Deno.env.get("COBBLE_HOME") ?? join(homeDir(), ".cobble");

  const paths: Paths = {
    home,
    sessions: join(home, "sessions"),
    skills: join(home, "skills"),
    extensions: join(home, "extensions"),
    agents: join(home, "agents"),
    logs: join(home, "logs"),
    kv: join(home, "cobble.db"),
    settingsFile: join(home, "settings.json"),
    credentialsFile: join(home, "credentials.json"),
    mcpFile: join(home, "mcp.json"),
    agentsMdFile: join(home, "AGENTS.md"),
    workspace: Deno.env.get("COBBLE_WORKSPACE") ?? join(homeDir(), "Cobble"),
    ensure: async () => {
      for (
        const dir of [
          home,
          paths.sessions,
          paths.skills,
          paths.extensions,
          paths.agents,
          paths.logs,
        ]
      ) {
        await Deno.mkdir(dir, { recursive: true });
      }
    },
  };

  return paths;
}

export interface PathsConfig {
  /** Override `COBBLE_HOME`; tests pass a temp dir. */
  home?: string;
}

export const pathsPlugin = definePlugin<PathsConfig | undefined>({
  name: "paths",
  provide: ["paths"],
  apply: async (ctx, config) => {
    const paths = resolvePaths(config?.home);
    await paths.ensure();
    ctx.provide("paths", paths);
  },
});
