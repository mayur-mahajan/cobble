/**
 * Running a command line, and killing what it started.
 *
 * The two are one contract because they are coupled: POSIX can signal a whole
 * tree at once *only* because the child was spawned into its own process group,
 * so the spawn options and the kill have to agree. Splitting them would let one
 * change without the other.
 *
 * The kill is also where the platforms differ most in kind rather than detail.
 * POSIX signals a pid — synchronous, nothing to wait for. Windows shells out to
 * `taskkill`, which is a process of its own, so `killTree` is asynchronous
 * everywhere and its result must be awaited even where there is nothing to wait
 * for.
 */

import type { Exec } from "../exec.ts";

/** Just enough of `Deno.ChildProcess` to kill it. */
export interface KillableChild {
  readonly pid: number;
  kill(signal?: Deno.Signal): void;
}

export interface ProcessDeps {
  exec: Exec;
  /** Signal a pid; a negative pid signals a whole process group on POSIX. */
  kill: (pid: number, signal: Deno.Signal) => void;
}

/** Reads an environment variable, or nothing when it is unset or unreadable. */
export type EnvLookup = (name: string) => string | undefined;

export interface ProcessOps {
  readonly os: "posix" | "windows";

  /**
   * The shell invocation for a command line.
   *
   * `env` rather than a resolved value because only POSIX consults the
   * environment, and reading it on Windows would ask for a permission that
   * platform never needs.
   */
  shell(command: string, env: EnvLookup): { cmd: string; args: string[] };

  /** Spawn options that make the child killable as a whole tree. */
  spawnOptions(): Record<string, unknown>;

  /**
   * Kill the tree, resolving once the kill itself is done.
   *
   * Never rejects — the process may already be gone, which is a success.
   */
  killTree(child: KillableChild, deps: ProcessDeps): Promise<void>;
}

/** Last resort: the direct child only, leaving any grandchildren behind. */
export function directKill(child: KillableChild): void {
  try {
    child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}
