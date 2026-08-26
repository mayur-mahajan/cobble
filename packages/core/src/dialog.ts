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
 * Cancelling is not an error: it returns `undefined`, and the caller leaves the
 * folder where it was.
 */

export interface FolderDialogOptions {
  /** Where the panel opens. */
  startIn?: string;
  prompt?: string;
}

export class DialogUnavailable extends Error {
  override readonly name = "DialogUnavailable";
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(command: string, args: string[]): Promise<Run> {
  const { code, stdout, stderr } = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout).trim(),
    stderr: new TextDecoder().decode(stderr).trim(),
  };
}

/** True when the command exists and can be spawned at all. */
async function present(command: string, probe: string[]): Promise<boolean> {
  try {
    await run(command, probe);
    return true;
  } catch {
    return false;
  }
}

/**
 * Open the system folder picker. Resolves to the chosen absolute path, or
 * `undefined` if the person cancelled.
 *
 * @throws DialogUnavailable when the platform has no picker Cobble can drive —
 * the caller should fall back to asking for a typed path.
 */
export async function chooseFolder(
  options: FolderDialogOptions = {},
  os: typeof Deno.build.os = Deno.build.os,
): Promise<string | undefined> {
  const prompt = options.prompt ?? "Choose a working folder";

  if (os === "darwin") return await macosFolder(prompt, options.startIn);
  if (os === "linux") return await linuxFolder(prompt, options.startIn);
  if (os === "windows") return await windowsFolder(prompt, options.startIn);
  throw new DialogUnavailable(`no folder picker for ${os}`);
}

async function macosFolder(prompt: string, startIn?: string): Promise<string | undefined> {
  // Two statements: bring the panel to the front, then ask. Without the
  // activate, the dialog can open behind the app window.
  const script = startIn
    ? `POSIX path of (choose folder with prompt ${quote(prompt)} ` +
      `default location POSIX file ${quote(startIn)})`
    : `POSIX path of (choose folder with prompt ${quote(prompt)})`;

  let result: Run;
  try {
    result = await run("osascript", [
      "-e",
      'tell application "System Events" to activate',
      "-e",
      script,
    ]);
  } catch (error) {
    throw new DialogUnavailable(`osascript is unavailable: ${String(error)}`);
  }

  if (result.code !== 0) {
    // Cancelling exits non-zero with a specific message; anything else is real.
    if (/User canceled|-128/i.test(result.stderr)) return undefined;
    throw new DialogUnavailable(result.stderr || "the folder dialog failed");
  }
  // `POSIX path of` yields a trailing slash for directories.
  return result.stdout.replace(/\/$/, "") || undefined;
}

async function linuxFolder(prompt: string, startIn?: string): Promise<string | undefined> {
  if (await present("zenity", ["--version"])) {
    const args = ["--file-selection", "--directory", "--title", prompt];
    if (startIn) args.push("--filename", `${startIn}/`);
    const result = await run("zenity", args);
    if (result.code !== 0) return undefined; // 1 is cancel
    return result.stdout || undefined;
  }

  if (await present("kdialog", ["--version"])) {
    const result = await run("kdialog", [
      "--title",
      prompt,
      "--getexistingdirectory",
      startIn ?? ".",
    ]);
    if (result.code !== 0) return undefined;
    return result.stdout || undefined;
  }

  throw new DialogUnavailable("install zenity or kdialog to browse for a folder");
}

async function windowsFolder(prompt: string, startIn?: string): Promise<string | undefined> {
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
    `$d.Description = ${psQuote(prompt)}`,
    startIn ? `$d.SelectedPath = ${psQuote(startIn)}` : "",
    "if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath }",
  ].filter(Boolean).join("; ");

  let result: Run;
  try {
    result = await run("powershell", ["-NoProfile", "-STA", "-Command", script]);
  } catch (error) {
    throw new DialogUnavailable(`powershell is unavailable: ${String(error)}`);
  }
  if (result.code !== 0) throw new DialogUnavailable(result.stderr || "the folder dialog failed");
  return result.stdout || undefined;
}

/** AppleScript string literal. */
export function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** PowerShell single-quoted literal. */
export function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}
