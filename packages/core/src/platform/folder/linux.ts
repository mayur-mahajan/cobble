/**
 * Linux folder picker: `zenity`, falling back to `kdialog`.
 *
 * The only platform where the tool may simply be absent — a headless box or a
 * minimal desktop has neither — so this is the one picker whose `command` can
 * refuse.
 */

import { type Exec, type ExecResult, present } from "../exec.ts";
import {
  DialogUnavailable,
  type FolderCommand,
  type FolderPicker,
  type FolderRequest,
} from "./picker.ts";

export const linuxPicker: FolderPicker = {
  os: "linux",

  async command({ prompt, startIn }: FolderRequest, exec: Exec): Promise<FolderCommand> {
    if (await present(exec, "zenity", ["--version"])) {
      const args = ["--file-selection", "--directory", "--title", prompt];
      if (startIn) args.push("--filename", `${startIn}/`);
      return { cmd: "zenity", args };
    }

    if (await present(exec, "kdialog", ["--version"])) {
      return {
        cmd: "kdialog",
        args: ["--title", prompt, "--getexistingdirectory", startIn ?? "."],
      };
    }

    throw new DialogUnavailable("install zenity or kdialog to browse for a folder");
  },

  parse(result: ExecResult): string | undefined {
    // Both tools exit non-zero on cancel (zenity uses 1) and neither
    // distinguishes that from a failure, so a non-zero exit is taken as cancel.
    if (result.code !== 0) return undefined;
    return result.stdout.trim() || undefined;
  },
};
