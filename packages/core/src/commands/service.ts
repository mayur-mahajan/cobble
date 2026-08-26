/**
 * Slash command registry (PLAN.md §8.2).
 *
 * Provided as `ctx.commands`. Every capability that adds a command registers it
 * here, and the same specs drive the UI's slash popup and its subcommand
 * drill-down (§12.3).
 */

import type { Context, Disposer } from "@cobble/kernel";
import type { ContentPart } from "@cobble/ai";
import { extractFlags, isCommand, splitCommandLine } from "./parser.ts";

export interface CommandArg {
  name: string;
  description: string;
  required?: boolean;
  variadic?: boolean;
  /** Powers the UI's argument completion (§12.3). */
  complete?: (prefix: string, ctx: Context) => Promise<string[]>;
}

export interface CommandInvocation {
  args: string[];
  flags: Record<string, string | boolean>;
  sessionId: string;
  ctx: Context;
}

export type CommandOutcome =
  /** Rendered as a dim system note in the thread. */
  | { kind: "message"; text: string }
  /** Becomes a user turn — this is how skills are invoked (§9.3). */
  | { kind: "prompt"; parts: ContentPart[] }
  /** Opens a UI surface (settings, agents manager). */
  | { kind: "ui"; view: string; props?: unknown };

export interface CommandSpec {
  name: string;
  description: string;
  /** Shown in the slash popup next to the name. */
  argumentHint?: string;
  subcommands?: CommandSpec[];
  args?: CommandArg[];
  /** Boolean flags, so `--flag value` is not mis-parsed as taking a value. */
  booleanFlags?: string[];
  run?: (invocation: CommandInvocation) => Promise<CommandOutcome>;
  /**
   * Context of the plugin that registered this command. `registerCommand` fills
   * it in, so a command can reach the services its own plugin declared — the
   * registry's context has no visibility of them.
   */
  ownerCtx?: Context;
}

export interface ParsedCommand {
  /** Deepest matched spec. */
  spec: CommandSpec;
  /** Names walked to reach it, e.g. `["skill", "add"]`. */
  path: string[];
  args: string[];
  flags: Record<string, string | boolean>;
}

export interface CommandService {
  register(spec: CommandSpec): Disposer;
  list(): CommandSpec[];
  get(name: string): CommandSpec | undefined;
  parse(input: string): ParsedCommand | null;
  execute(input: string, sessionId: string): Promise<CommandOutcome>;
  /** Completions for the argument at `index` of a partially typed command. */
  complete(input: string, sessionId: string): Promise<string[]>;
}

declare module "@cobble/kernel" {
  interface Context {
    commands: CommandService;
  }
  interface Events {
    "command/registered"(name: string): void;
    "command/executed"(name: string, outcome: CommandOutcome): void;
  }
}

/** Collect every boolean flag declared along a spec path. */
function booleanFlagsFor(spec: CommandSpec): Set<string> {
  return new Set(spec.booleanFlags ?? []);
}

export class Commands implements CommandService {
  private readonly specs = new Map<string, CommandSpec>();

  constructor(private readonly ctx: Context) {}

  register(spec: CommandSpec): Disposer {
    const previous = this.specs.get(spec.name);
    if (previous) {
      this.ctx.logger.warn(`command "/${spec.name}" replaced an existing registration`);
    }
    this.specs.set(spec.name, spec);
    this.ctx.emit("command/registered", spec.name);

    let armed = true;
    return () => {
      if (!armed) return;
      armed = false;
      if (this.specs.get(spec.name) !== spec) return;
      if (previous) this.specs.set(spec.name, previous);
      else this.specs.delete(spec.name);
    };
  }

  list(): CommandSpec[] {
    return [...this.specs.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): CommandSpec | undefined {
    return this.specs.get(name);
  }

  parse(input: string): ParsedCommand | null {
    if (!isCommand(input)) return null;
    const tokens = splitCommandLine(input);
    const head = tokens.shift();
    if (!head) return null;

    const root = this.specs.get(head);
    if (!root) return null;

    let spec: CommandSpec = root;
    const path = [head];
    // Walk as deep as the subcommand tree allows.
    for (;;) {
      const subcommands = spec.subcommands;
      if (tokens.length === 0 || !subcommands?.length) break;
      const child: CommandSpec | undefined = subcommands.find((s) => s.name === tokens[0]);
      if (!child) break;
      path.push(tokens.shift()!);
      spec = child;
    }

    const { tokens: args, flags } = extractFlags(tokens, booleanFlagsFor(spec));
    return { spec, path, args, flags };
  }

  async execute(input: string, sessionId: string): Promise<CommandOutcome> {
    const parsed = this.parse(input);
    if (!parsed) {
      const name = splitCommandLine(input)[0] ?? "";
      return {
        kind: "message",
        text: `Unknown command: /${name}. Try /help.`,
      };
    }

    const { spec, path, args, flags } = parsed;

    if (!spec.run) {
      // A group with no handler of its own lists what it does have.
      const children = spec.subcommands ?? [];
      const lines = children.map((c) => `  ${c.name.padEnd(12)} ${c.description}`);
      return {
        kind: "message",
        text: lines.length
          ? `/${path.join(" ")} — ${spec.description}\n${lines.join("\n")}`
          : `/${path.join(" ")} takes no action.`,
      };
    }

    // Missing required arguments are reported, not thrown.
    const required = (spec.args ?? []).filter((a) => a.required);
    if (args.length < required.length) {
      const missing = required.slice(args.length).map((a) => `<${a.name}>`).join(" ");
      return { kind: "message", text: `/${path.join(" ")} needs ${missing}` };
    }

    let outcome: CommandOutcome;
    try {
      outcome = await spec.run({ args, flags, sessionId, ctx: spec.ownerCtx ?? this.ctx });
    } catch (error) {
      outcome = {
        kind: "message",
        text: `/${path.join(" ")} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }

    this.ctx.emit("command/executed", path.join(" "), outcome);
    return outcome;
  }

  async complete(input: string, sessionId: string): Promise<string[]> {
    void sessionId;
    if (!isCommand(input)) return [];

    const trailingSpace = /\s$/.test(input);
    const tokens = splitCommandLine(input);

    // Still typing the command name.
    if (tokens.length === 0 || (tokens.length === 1 && !trailingSpace)) {
      const prefix = tokens[0] ?? "";
      return this.list()
        .filter((s) => s.name.startsWith(prefix))
        .map((s) => `/${s.name}`);
    }

    const head = tokens.shift()!;
    const root = this.specs.get(head);
    if (!root) return [];

    let spec: CommandSpec = root;
    for (;;) {
      const subcommands = spec.subcommands;
      if (tokens.length === 0 || !subcommands?.length) break;
      const child: CommandSpec | undefined = subcommands.find((s) => s.name === tokens[0]);
      if (!child) break;
      tokens.shift();
      spec = child;
    }

    const partial = trailingSpace ? "" : (tokens.pop() ?? "");

    if (spec.subcommands?.length) {
      const matches = spec.subcommands
        .filter((s) => s.name.startsWith(partial))
        .map((s) => s.name);
      if (matches.length > 0) return matches;
    }

    const arg = spec.args?.[tokens.length];
    if (!arg?.complete) return [];
    try {
      return (await arg.complete(partial, spec.ownerCtx ?? this.ctx))
        .filter((v) => v.startsWith(partial));
    } catch {
      return [];
    }
  }
}
