/**
 * Which process behaviour a platform gets.
 *
 * Unlike the picker and keychain registries this always answers: every
 * non-Windows platform Deno runs on is POSIX enough for `$SHELL -c` and a
 * process-group signal.
 */

import type { ProcessOps } from "./ops.ts";
import { posixProcess } from "./posix.ts";
import { windowsProcess } from "./windows.ts";

export function processFor(os: typeof Deno.build.os): ProcessOps {
  return os === "windows" ? windowsProcess : posixProcess;
}

export { posixProcess, windowsProcess };
export {
  directKill,
  type EnvLookup,
  type KillableChild,
  type ProcessDeps,
  type ProcessOps,
} from "./ops.ts";
