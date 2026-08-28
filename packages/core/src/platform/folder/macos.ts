/** macOS folder picker: `osascript` drives the standard "choose folder" panel. */

import type { ExecResult } from "../exec.ts";
import { DialogUnavailable, type FolderPicker } from "./picker.ts";

/** AppleScript string literal. */
export function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export const macosPicker: FolderPicker = {
  os: "darwin",

  command({ prompt, startIn }) {
    const script = startIn
      ? `POSIX path of (choose folder with prompt ${quote(prompt)} ` +
        `default location POSIX file ${quote(startIn)})`
      : `POSIX path of (choose folder with prompt ${quote(prompt)})`;

    // Two statements: bring the panel to the front, then ask. Without the
    // activate, the dialog can open behind the app window.
    return Promise.resolve({
      cmd: "osascript",
      args: ["-e", 'tell application "System Events" to activate', "-e", script],
    });
  },

  parse(result: ExecResult): string | undefined {
    const stdout = result.stdout.trim();
    if (result.code !== 0) {
      // Cancelling exits non-zero with a specific message; anything else is real.
      if (/User canceled|-128/i.test(result.stderr)) return undefined;
      throw new DialogUnavailable(result.stderr.trim() || "the folder dialog failed");
    }
    // `POSIX path of` yields a trailing slash for directories.
    return stdout.replace(/\/$/, "") || undefined;
  },
};
