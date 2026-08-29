/** POSIX: `$SHELL -c`, and a group signal that reaches every descendant. */

import {
  directKill,
  type EnvLookup,
  type KillableChild,
  type ProcessDeps,
  type ProcessOps,
} from "./ops.ts";

export const posixProcess: ProcessOps = {
  os: "posix",

  shell(command: string, env: EnvLookup) {
    return { cmd: env("SHELL") ?? "/bin/sh", args: ["-c", command] };
  },

  // Detaching gives the child its own process group, which is what makes the
  // negative-pid signal below reach the whole tree.
  spawnOptions: () => ({ setsid: true }),

  killTree(child: KillableChild, deps: ProcessDeps): Promise<void> {
    try {
      deps.kill(-child.pid, "SIGKILL");
    } catch {
      // No such group — the shell may have died before its group was set up.
      directKill(child);
    }
    return Promise.resolve();
  },
};
