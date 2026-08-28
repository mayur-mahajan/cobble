/**
 * The seam between Cobble and the programs a platform ships.
 *
 * Every OS-specific path in this codebase ends in an exec — `osascript`,
 * `zenity`, `powershell`, `security`, `secret-tool` — and each one is the part
 * a Linux CI runner can never execute. Routing them all through one injectable
 * function is what makes the macOS and Windows branches testable anywhere: the
 * branch runs and is asserted against, only the process does not.
 *
 * Output is returned raw. Trimming belongs to whoever parses it, because the
 * difference between `\n` and `\r\n` is itself platform behaviour worth
 * asserting.
 */

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  /** Written to the child's stdin and closed; omit for no stdin at all. */
  stdin?: string;
  env?: Record<string, string>;
  /**
   * Discard the child's output instead of capturing it.
   *
   * For a launcher — `xdg-open`, `start` — capturing is a hazard rather than a
   * convenience: the browser it spawns can inherit the pipe and hold it open,
   * and the wait never ends. Callers that only need the exit code say so.
   */
  discardOutput?: boolean;
}

/** What a platform module is given instead of `Deno.Command`. */
export type Exec = (
  command: string,
  args: string[],
  options?: ExecOptions,
) => Promise<ExecResult>;

/** The real one. */
export const spawn: Exec = async (command, args, options = {}) => {
  const { stdin, env, discardOutput } = options;
  const child = new Deno.Command(command, {
    args,
    env,
    stdin: stdin === undefined ? "null" : "piped",
    stdout: discardOutput ? "null" : "piped",
    stderr: discardOutput ? "null" : "piped",
  }).spawn();

  if (stdin !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdin));
    await writer.close();
  }

  const { code, stdout, stderr } = await child.output();
  return {
    code,
    stdout: discardOutput ? "" : new TextDecoder().decode(stdout),
    stderr: discardOutput ? "" : new TextDecoder().decode(stderr),
  };
};

/** True when the command exists and can be spawned at all. */
export async function present(exec: Exec, command: string, probe: string[]): Promise<boolean> {
  try {
    await exec(command, probe);
    return true;
  } catch {
    return false;
  }
}
