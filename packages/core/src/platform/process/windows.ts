/** Windows: `cmd.exe /c`, and `taskkill /T` to take the tree down. */

import { directKill, type KillableChild, type ProcessDeps, type ProcessOps } from "./ops.ts";

export const windowsProcess: ProcessOps = {
  os: "windows",

  // /d skips AutoRun commands from the registry, /s fixes quote handling.
  shell: (command: string) => ({ cmd: "cmd.exe", args: ["/d", "/s", "/c", command] }),

  spawnOptions: () => ({}),

  async killTree(child: KillableChild, deps: ProcessDeps): Promise<void> {
    try {
      // `taskkill` is a process of its own, and awaiting it is not optional:
      // an unawaited spawn outlives the tool call that started it, and the
      // caller has already returned by the time it lands.
      await deps.exec("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        discardOutput: true,
      });
      return;
    } catch {
      // taskkill is missing or refused; fall through to the direct kill.
    }
    directKill(child);
  },
};
