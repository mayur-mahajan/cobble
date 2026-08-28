/**
 * The folder-picker contract (§13.1 support).
 *
 * A picker is split in three so that only the middle step needs a machine:
 * build the command, run it, read the result. `command` and `parse` are the
 * platform's real knowledge — the AppleScript, the zenity flags, which exit
 * code means "cancelled" — and both are ordinary functions any runner can test.
 */

import type { Exec, ExecResult } from "../exec.ts";

export interface FolderRequest {
  prompt: string;
  /** Where the panel opens. */
  startIn?: string;
}

export interface FolderCommand {
  cmd: string;
  args: string[];
}

export class DialogUnavailable extends Error {
  override readonly name = "DialogUnavailable";
}

export interface FolderPicker {
  readonly os: typeof Deno.build.os;

  /**
   * The command that opens the panel.
   *
   * Takes `exec` because a platform may have to look before it leaps — Linux
   * has two possible pickers and neither is guaranteed installed.
   *
   * @throws DialogUnavailable when the platform has nothing usable.
   */
  command(request: FolderRequest, exec: Exec): Promise<FolderCommand>;

  /**
   * The chosen path, or `undefined` when the person cancelled.
   *
   * @throws DialogUnavailable when the panel failed for a real reason.
   */
  parse(result: ExecResult): string | undefined;
}
