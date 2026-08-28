/** Windows folder picker: PowerShell drives `FolderBrowserDialog`. */

import type { ExecResult } from "../exec.ts";
import { DialogUnavailable, type FolderPicker } from "./picker.ts";

/** PowerShell single-quoted literal. */
export function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export const windowsPicker: FolderPicker = {
  os: "windows",

  command({ prompt, startIn }) {
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
      `$d.Description = ${psQuote(prompt)}`,
      startIn ? `$d.SelectedPath = ${psQuote(startIn)}` : "",
      "if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath }",
    ].filter(Boolean).join("; ");

    return Promise.resolve({
      cmd: "powershell",
      args: ["-NoProfile", "-STA", "-Command", script],
    });
  },

  parse(result: ExecResult): string | undefined {
    if (result.code !== 0) {
      throw new DialogUnavailable(result.stderr.trim() || "the folder dialog failed");
    }
    // Cancelling leaves the dialog's output empty rather than failing.
    return result.stdout.trim() || undefined;
  },
};
