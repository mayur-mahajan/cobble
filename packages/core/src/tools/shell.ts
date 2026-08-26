/**
 * `shell` (PLAN.md §7.4).
 *
 * Runs a command line through the platform shell, merges stdout and stderr,
 * tail-truncates to 30 KB, and kills the whole process tree on timeout or abort
 * — a process group on POSIX, `taskkill /T` on Windows.
 */

import { z } from "zod";
import { defineTool, type ToolResult } from "@cobble/loop";
import { MAX_SHELL_BYTES, resolvePath, truncateTail } from "./shared.ts";

const DEFAULT_TIMEOUT_MS = 120_000;

function shellCommand(command: string): { cmd: string; args: string[] } {
  if (Deno.build.os === "windows") return { cmd: "cmd.exe", args: ["/d", "/s", "/c", command] };
  const shell = Deno.env.get("SHELL") ?? "/bin/sh";
  return { cmd: shell, args: ["-c", command] };
}

/** Kill the process *tree*, not just the direct child. */
async function killTree(child: Deno.ChildProcess): Promise<void> {
  if (Deno.build.os === "windows") {
    try {
      const kill = new Deno.Command("taskkill", {
        args: ["/pid", String(child.pid), "/T", "/F"],
        stdout: "null",
        stderr: "null",
      });
      await kill.output();
      return;
    } catch {
      // fall through to the direct kill
    }
  } else {
    try {
      // The child leads its own process group (see `setsid` below), so a
      // negative pid signals every descendant.
      Deno.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // fall through
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // already gone
  }
}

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
    const { cmd, args } = shellCommand(command);

    let child: Deno.ChildProcess;
    try {
      child = new Deno.Command(cmd, {
        args,
        cwd: workingDir,
        stdout: "piped",
        stderr: "piped",
        stdin: "null",
        // Detaching gives the child its own process group so the whole tree can
        // be signalled at once.
        ...(Deno.build.os === "windows" ? {} : { setsid: true } as Record<string, unknown>),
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

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void killTree(child);
    }, timeout);

    const onAbort = () => void killTree(child);
    tctx.signal.addEventListener("abort", onAbort, { once: true });

    let output: Deno.CommandOutput;
    try {
      output = await child.output();
    } finally {
      clearTimeout(timer);
      tctx.signal.removeEventListener("abort", onAbort);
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
