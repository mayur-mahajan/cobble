/**
 * Kernel plugin: provides `ctx.tools` and `ctx.loop` (PLAN.md §6.1, §6.5).
 */

import { type Context, definePlugin, type Disposer } from "@cobble/kernel";
import type { AnyToolDef, ToolRegistry } from "./tool.ts";
import { type LoopOptions, runTurn, type TurnStream } from "./loop.ts";
import { type AgentBase, AgentHandle, type AgentHandleOptions } from "./agent.ts";

export interface LoopService {
  /** Run a single turn against the given options. */
  runTurn(ctx: Context, opts: LoopOptions): TurnStream;
  /** Create a stateful handle for one session. */
  createAgent(ctx: Context, base: AgentBase, options?: AgentHandleOptions): AgentHandle;
}

declare module "@cobble/kernel" {
  interface Context {
    tools: ToolRegistry;
    loop: LoopService;
  }
}

class Registry implements ToolRegistry {
  private readonly tools = new Map<string, AnyToolDef>();
  private readonly logWarn: (message: string) => void;
  private readonly emit: (name: string) => void;

  constructor(logWarn: (message: string) => void, emit: (name: string) => void) {
    this.logWarn = logWarn;
    this.emit = emit;
  }

  /**
   * Add a tool and return its undo. This is a *plain* disposer, not a tracked
   * effect: the registry has no way to know which fiber is calling. Wrap it with
   * {@link registerTool} so the registration unwinds with the caller's plugin.
   */
  register(tool: AnyToolDef): Disposer {
    const previous = this.tools.get(tool.name);
    if (previous && previous !== tool) {
      this.logWarn(`tool "${tool.name}" replaced an existing registration`);
    }
    this.tools.set(tool.name, tool);
    this.emit(tool.name);

    let armed = true;
    return () => {
      if (!armed) return;
      armed = false;
      // Only withdraw if we are still the current holder of the name, and
      // restore whatever we shadowed.
      if (this.tools.get(tool.name) !== tool) return;
      if (previous && previous !== tool) this.tools.set(tool.name, previous);
      else this.tools.delete(tool.name);
    };
  }

  get(name: string): AnyToolDef | undefined {
    return this.tools.get(name);
  }

  list(filter?: { names?: string[] }): AnyToolDef[] {
    const all = [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name));
    if (!filter?.names) return all;
    const wanted = new Set(filter.names);
    return all.filter((t) => wanted.has(t.name));
  }
}

/**
 * Register a tool as a tracked effect of the *caller's* fiber, so unloading that
 * plugin (or an agent-authored extension) removes the tool automatically. Every
 * registration site in Cobble goes through this.
 */
export function registerTool(ctx: Context, tool: AnyToolDef): Disposer {
  return ctx.effect(() => ctx.tools.register(tool), `tool ${tool.name}`);
}

export function registerTools(ctx: Context, tools: AnyToolDef[]): Disposer {
  return ctx.effect(function* () {
    for (const tool of tools) yield ctx.tools.register(tool);
  }, `tools ${tools.map((t) => t.name).join(",")}`);
}

export const loopPlugin = definePlugin({
  name: "loop",
  provide: ["tools", "loop"],
  apply: (ctx) => {
    ctx.provide(
      "tools",
      new Registry(
        (message) => ctx.logger.warn(message),
        (name) => ctx.emit("tool/registered", name),
      ),
    );

    const loop: LoopService = {
      runTurn: (scoped, opts) => runTurn(scoped, opts),
      createAgent: (scoped, base, options) => new AgentHandle(scoped, base, options),
    };
    ctx.provide("loop", loop);
  },
});
