/**
 * `shell` (PLAN.md §7.4).
 *
 * Runs a command line through the platform shell, merges stdout and stderr,
 * tail-truncates to 30 KB, and kills the whole process tree on timeout or abort
 * — a process group on POSIX, `taskkill /T` on Windows.
 *
 * Which shell, which spawn options, and how a tree is killed live behind
 * `ProcessOps` in platform/process/; what is here is the part every platform
 * shares.
 */

import { z } from "zod";
import { defineTool, type ToolResult } from "@cobble/loop";
import { spawn } from "../platform/exec.ts";
import { type ProcessDeps, processFor } from "../platform/process/mod.ts";
import { MAX_SHELL_BYTES, resolvePath, truncateTail } from "./shared.ts";

const DEFAULT_TIMEOUT_MS = 120_000;

const ops = processFor(Deno.build.os);
const processDeps: ProcessDeps = {
  exec: spawn,
  kill: (pid, signal) => Deno.kill(pid, signal),
};

/** `Deno.env.get` throws without --allow-env; an unreadable variable is unset. */
const readEnv = (name: string): string | undefined => {
  try {
    return Deno.env.get(name);
  } catch {
    return undefined;
  }
};

export const shellTool = defineTool({
  name: "shell",
  label: "Run command",
  description:
    "Run a shell command in the working directory. Returns merged stdout and stderr. Use for " +
    "builds, tests, and version control — not for reading or editing files, which have their " +
    "own tools.",
  concurrency: "sequential",
  parameters: z.object({
    command: z.string().min(1),
    cwd: z.string().optional(),
    timeoutMs: z.number().int().positive().max(600_000).optional(),
  }),
  summarize: (args) => args.command.length > 60 ? `${args.command.slice(0, 57)}…` : args.command,
  // The command line is the permission specifier (§7.3).
  specifier: (args) => args.command,
  execute: async ({ command, cwd, timeoutMs }, tctx): Promise<ToolResult> => {
    const workingDir = cwd ? resolvePath(tctx.cwd, cwd) : tctx.cwd;
    const timeout = timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const { cmd, args } = ops.shell(command, readEnv);

    let child: Deno.ChildProcess;
    try {
      child = new Deno.Command(cmd, {
        args,
        cwd: workingDir,
        stdout: "piped",
        stderr: "piped",
        stdin: "null",
        ...ops.spawnOptions(),
      }).spawn();
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Failed to start: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }

    // Both triggers fire from outside the await below — a timer and an event —
    // so each kill is kept and awaited before this call is over. On Windows a
    // kill spawns `taskkill`; unawaited, that process outlives the tool call
    // that started it and lands in whatever runs next.
    let timedOut = false;
    const kills: Array<Promise<void>> = [];
    const kill = () => void kills.push(ops.killTree(child, processDeps));

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeout);

    const onAbort = () => kill();
    tctx.signal.addEventListener("abort", onAbort, { once: true });

    let output: Deno.CommandOutput;
    try {
      output = await child.output();
    } finally {
      clearTimeout(timer);
      tctx.signal.removeEventListener("abort", onAbort);
      await Promise.allSettled(kills);
    }

    const decoder = new TextDecoder();
    const merged = `${decoder.decode(output.stdout)}${decoder.decode(output.stderr)}`;
    const { text, truncated } = truncateTail(merged, MAX_SHELL_BYTES);

    const notes: string[] = [];
    if (truncated) notes.push(`(output truncated to the last ${MAX_SHELL_BYTES} bytes)`);
    if (timedOut) notes.push(`Timed out after ${timeout}ms; the process tree was killed.`);
    if (tctx.signal.aborted) notes.push("Aborted.");
    if (output.code !== 0 && !timedOut) notes.push(`Exit code ${output.code}.`);

    const body = [text.trimEnd(), ...notes].filter(Boolean).join("\n");
    return {
      content: [{ type: "text", text: body || `Exit code ${output.code} (no output)` }],
      isError: output.code !== 0 || timedOut,
      detail: { exitCode: output.code, timedOut, truncated, cwd: workingDir },
    };
  },
});
