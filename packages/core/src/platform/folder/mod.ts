/**
 * Which picker a platform gets.
 *
 * The registry is the only place that maps an OS name to an implementation;
 * `chooseFolder` in dialog.ts holds the flow shared by all of them.
 */

import type { FolderPicker } from "./picker.ts";
import { macosPicker } from "./macos.ts";
import { linuxPicker } from "./linux.ts";
import { windowsPicker } from "./windows.ts";

const PICKERS: Partial<Record<typeof Deno.build.os, FolderPicker>> = {
  darwin: macosPicker,
  linux: linuxPicker,
  windows: windowsPicker,
};

/** The picker for `os`, or undefined on a platform Cobble cannot drive. */
export function pickerFor(os: typeof Deno.build.os): FolderPicker | undefined {
  return PICKERS[os];
}

export { linuxPicker, macosPicker, windowsPicker };
export { quote } from "./macos.ts";
export { psQuote } from "./windows.ts";
export {
  DialogUnavailable,
  type FolderCommand,
  type FolderPicker,
  type FolderRequest,
} from "./picker.ts";
