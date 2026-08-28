/**
 * Handing a URL to the platform's default browser.
 *
 * The same five lines used to sit in three places — the OAuth flow, the
 * `--server` startup banner, and the desktop shell's external-link handler —
 * which is three chances for one of them to be wrong on a platform nobody runs
 * locally. One implementation behind the `Exec` seam, tested for all three.
 */

import { type Exec, spawn } from "./exec.ts";

/** The command that hands `url` to whatever the platform opens URLs with. */
export function openUrlCommand(
  os: typeof Deno.build.os,
  url: string,
): { cmd: string; args: string[] } {
  if (os === "darwin") return { cmd: "open", args: [url] };
  // The empty string is the window title `start` otherwise steals from the URL.
  if (os === "windows") return { cmd: "cmd", args: ["/c", "start", "", url] };
  return { cmd: "xdg-open", args: [url] };
}

/**
 * Open `url`. Resolves to whether the platform accepted it — a machine with no
 * browser at all is a normal outcome here, never an error the caller must
 * handle.
 */
export async function openUrl(
  url: string,
  os: typeof Deno.build.os = Deno.build.os,
  exec: Exec = spawn,
): Promise<boolean> {
  const { cmd, args } = openUrlCommand(os, url);
  try {
    const result = await exec(cmd, args, { discardOutput: true });
    return result.code === 0;
  } catch {
    return false;
  }
}
