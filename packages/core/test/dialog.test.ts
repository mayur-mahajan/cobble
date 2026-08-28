/**
 * Native folder picker (§13.1 support).
 *
 * The panel itself cannot be driven from a test — it waits for a person — but
 * everything around it can, on any machine: which command each platform builds,
 * and how each one reads the result back. Before the `Exec` seam existed these
 * branches only ran on their own OS, so the macOS and Windows paths were
 * exercised by CI alone and a mistake in either reached a release unseen.
 */

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  chooseFolder,
  DialogUnavailable,
  type Exec,
  type ExecResult,
  linuxPicker,
  macosPicker,
  openUrl,
  openUrlCommand,
  psQuote,
  quote,
  windowsPicker,
} from "../mod.ts";

const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "" });
const failed = (code: number, stderr: string): ExecResult => ({ code, stdout: "", stderr });

/** An exec that records what it was asked to run and replays canned results. */
function fakeExec(
  reply: (command: string, args: string[]) => ExecResult | Error,
): Exec & { calls: Array<{ command: string; args: string[]; stdin?: string }> } {
  const calls: Array<{ command: string; args: string[]; stdin?: string }> = [];
  const exec = (command: string, args: string[], options?: { stdin?: string }) => {
    calls.push({ command, args, stdin: options?.stdin });
    const result = reply(command, args);
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  };
  return Object.assign(exec, { calls });
}

// ── Escaping ──────────────────────────────────────────────────────────────────

Deno.test("AppleScript strings are escaped, so a quote in a path cannot break out", () => {
  assertEquals(quote("Choose a folder"), '"Choose a folder"');
  assertEquals(quote('say "hi"'), '"say \\"hi\\""');
  assertEquals(quote("back\\slash"), '"back\\\\slash"');
});

Deno.test("PowerShell strings double their single quotes", () => {
  assertEquals(psQuote("plain"), "'plain'");
  assertEquals(psQuote("it's"), "'it''s'");
});

// ── macOS ─────────────────────────────────────────────────────────────────────

Deno.test("macOS builds an osascript that activates first, then asks", async () => {
  const exec = fakeExec(() => ok("/Users/me/Code/"));
  const command = await macosPicker.command({ prompt: "Pick", startIn: "/Users/me" }, exec);

  assertEquals(command.cmd, "osascript");
  assertStringIncludes(command.args[1] ?? "", "System Events");
  assertStringIncludes(command.args[3] ?? "", 'choose folder with prompt "Pick"');
  assertStringIncludes(command.args[3] ?? "", 'default location POSIX file "/Users/me"');
});

Deno.test("macOS omits the default location when there is nowhere to start", async () => {
  const command = await macosPicker.command({ prompt: "Pick" }, fakeExec(() => ok("")));
  assertEquals((command.args[3] ?? "").includes("default location"), false);
});

Deno.test("macOS strips the trailing slash and reads a cancel as a cancel", () => {
  assertEquals(macosPicker.parse(ok("/Users/me/Code/\n")), "/Users/me/Code");
  assertEquals(macosPicker.parse(failed(1, "User canceled.")), undefined);
  assertEquals(macosPicker.parse(failed(1, "execution error: (-128)")), undefined);

  // Anything else is a real failure and must not look like a cancel.
  const error = assertThrown(() => macosPicker.parse(failed(1, "osascript: no display")));
  assertStringIncludes(error.message, "no display");
});

// ── Linux ─────────────────────────────────────────────────────────────────────

Deno.test("Linux prefers zenity", async () => {
  const exec = fakeExec(() => ok(""));
  const command = await linuxPicker.command({ prompt: "Pick", startIn: "/home/me" }, exec);

  assertEquals(command.cmd, "zenity");
  assertEquals(command.args.includes("--directory"), true);
  // zenity wants a trailing slash to open *in* the folder rather than select it.
  assertEquals(command.args.at(-1), "/home/me/");
});

Deno.test("Linux falls back to kdialog when zenity is not installed", async () => {
  const exec = fakeExec((command) =>
    command === "zenity" ? new Deno.errors.NotFound("zenity") : ok("")
  );
  const command = await linuxPicker.command({ prompt: "Pick" }, exec);

  assertEquals(command.cmd, "kdialog");
  assertEquals(command.args.includes("--getexistingdirectory"), true);
  assertEquals(exec.calls[0]?.command, "zenity", "zenity is probed first");
});

Deno.test("Linux with neither tool says which to install", async () => {
  const exec = fakeExec((command) => new Deno.errors.NotFound(command));
  const error = await assertRejects(
    () => linuxPicker.command({ prompt: "Pick" }, exec),
    DialogUnavailable,
  );
  assertStringIncludes(error.message, "zenity or kdialog");
});

Deno.test("Linux reads a non-zero exit as a cancel", () => {
  assertEquals(linuxPicker.parse(ok("/home/me/Code\n")), "/home/me/Code");
  assertEquals(linuxPicker.parse(failed(1, "")), undefined);
});

// ── Windows ───────────────────────────────────────────────────────────────────

Deno.test("Windows drives FolderBrowserDialog with a single-threaded PowerShell", async () => {
  const command = await windowsPicker.command(
    { prompt: "Pick", startIn: "C:\\Users\\me" },
    fakeExec(() => ok("")),
  );

  assertEquals(command.cmd, "powershell");
  // -STA is not optional: the dialog will not open on a multi-threaded apartment.
  assertEquals(command.args.includes("-STA"), true);
  const script = command.args.at(-1) ?? "";
  assertStringIncludes(script, "FolderBrowserDialog");
  assertStringIncludes(script, "$d.Description = 'Pick'");
  assertStringIncludes(script, "$d.SelectedPath = 'C:\\Users\\me'");
});

Deno.test("Windows reads empty output as a cancel, and a failure as a failure", () => {
  assertEquals(windowsPicker.parse(ok("C:\\Users\\me\\Code\r\n")), "C:\\Users\\me\\Code");
  assertEquals(windowsPicker.parse(ok("")), undefined);
  const error = assertThrown(() => windowsPicker.parse(failed(1, "Add-Type failed")));
  assertStringIncludes(error.message, "Add-Type failed");
});

// ── The shared flow ───────────────────────────────────────────────────────────

Deno.test("chooseFolder runs the picked platform's command and returns its answer", async () => {
  const exec = fakeExec(() => ok("/Users/me/Code/"));
  const chosen = await chooseFolder({ prompt: "Pick" }, "darwin", exec);

  assertEquals(chosen, "/Users/me/Code");
  assertEquals(exec.calls[0]?.command, "osascript");
});

Deno.test("a tool that cannot be spawned at all is reported as unavailable", async () => {
  const exec = fakeExec(() => new Deno.errors.NotFound("osascript"));
  const error = await assertRejects(
    () => chooseFolder({}, "darwin", exec),
    DialogUnavailable,
  );
  assertStringIncludes(error.message, "osascript is unavailable");
});

Deno.test("a platform with no picker refuses, rather than hanging or lying", async () => {
  const error = await assertRejects(
    () => chooseFolder({}, "aix" as typeof Deno.build.os),
    DialogUnavailable,
  );
  // The message is shown to a person, so it must name the platform.
  assertEquals(error.message.includes("aix"), true);
});

// ── Opening a URL ─────────────────────────────────────────────────────────────

Deno.test("each platform hands a URL to its own opener", () => {
  assertEquals(openUrlCommand("darwin", "https://x.test"), {
    cmd: "open",
    args: ["https://x.test"],
  });
  assertEquals(openUrlCommand("linux", "https://x.test"), {
    cmd: "xdg-open",
    args: ["https://x.test"],
  });
  // The empty argument is the window title; without it `start` takes the URL
  // as the title and opens nothing.
  assertEquals(openUrlCommand("windows", "https://x.test"), {
    cmd: "cmd",
    args: ["/c", "start", "", "https://x.test"],
  });
});

Deno.test("opening a URL discards the child's output", async () => {
  // Capturing it is a hang waiting to happen: the browser xdg-open spawns can
  // inherit the pipe and never close it.
  let options: { discardOutput?: boolean } | undefined;
  await openUrl("https://x.test", "linux", (_cmd, _args, opts) => {
    options = opts;
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  });
  assertEquals(options?.discardOutput, true);
});

Deno.test("a machine with no browser is a false, not a throw", async () => {
  const missing = await openUrl(
    "https://x.test",
    "linux",
    () => Promise.reject(new Deno.errors.NotFound("xdg-open")),
  );
  assertEquals(missing, false);

  const refused = await openUrl(
    "https://x.test",
    "darwin",
    () => Promise.resolve({ code: 1, stdout: "", stderr: "" }),
  );
  assertEquals(refused, false);
});

/** `assertThrows` cannot narrow to the error, and these assert on the message. */
function assertThrown(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    assert(error instanceof DialogUnavailable, `expected DialogUnavailable, got ${error}`);
    return error;
  }
  throw new Error("expected a throw");
}
