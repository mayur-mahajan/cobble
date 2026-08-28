/**
 * Native folder picker.
 *
 * The webview has no directory-picker API that yields a real path — the HTML
 * one hands back file entries with the path stripped — so the dialog is opened
 * by the process that actually needs the path: the local server.
 *
 * Each platform's own tool is used, so the dialog looks like the system's and
 * knows about sidebar favourites, network volumes, and hidden folders:
 *
 * - macOS   `osascript` → the standard "choose folder" panel
 * - Linux   `zenity`, falling back to `kdialog`
 * - Windows PowerShell → `FolderBrowserDialog`
 *
 * Only that knowledge is platform-specific, and it lives in `platform/folder/`
 * behind the `FolderPicker` seam. What is below is the part every platform
 * shares: pick the implementation, run its command through `Exec`, hand the
 * result back to it, and turn a missing tool into `DialogUnavailable`.
 *
 * Cancelling is not an error: it returns `undefined`, and the caller leaves the
 * folder where it was.
 */

import { type Exec, spawn } from "./platform/exec.ts";
import { DialogUnavailable, pickerFor } from "./platform/folder/mod.ts";

export interface FolderDialogOptions {
  /** Where the panel opens. */
  startIn?: string;
  prompt?: string;
}

/**
 * Open the system folder picker. Resolves to the chosen absolute path, or
 * `undefined` if the person cancelled.
 *
 * `os` and `exec` are seams, not configuration: passing them is how a test
 * exercises another platform's picker without that platform, or this one.
 *
 * @throws DialogUnavailable when the platform has no picker Cobble can drive —
 * the caller should fall back to asking for a typed path.
 */
export async function chooseFolder(
  options: FolderDialogOptions = {},
  os: typeof Deno.build.os = Deno.build.os,
  exec: Exec = spawn,
): Promise<string | undefined> {
  const picker = pickerFor(os);
  if (!picker) throw new DialogUnavailable(`no folder picker for ${os}`);

  const command = await picker.command(
    { prompt: options.prompt ?? "Choose a working folder", startIn: options.startIn },
    exec,
  );

  let result;
  try {
    result = await exec(command.cmd, command.args);
  } catch (error) {
    // The tool named itself as present and then could not be spawned at all.
    throw new DialogUnavailable(`${command.cmd} is unavailable: ${String(error)}`);
  }

  return picker.parse(result);
}

export { DialogUnavailable, psQuote, quote } from "./platform/folder/mod.ts";
export type { FolderCommand, FolderPicker, FolderRequest } from "./platform/folder/mod.ts";
