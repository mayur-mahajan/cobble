/** Slash command parsing, registry, and built-ins (PLAN.md §8.2). */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { Context } from "@cobble/kernel";
import { Commands, extractFlags, isCommand, tokenize } from "../mod.ts";
import type { CommandSpec } from "../mod.ts";

// ── Tokenizer ─────────────────────────────────────────────────────────────────

Deno.test("tokenizer honours quotes and preserves empty quoted strings", () => {
  assertEquals(tokenize(`skill add "my skill" --force`), ["skill", "add", "my skill", "--force"]);
  assertEquals(tokenize(`say 'it is fine'`), ["say", "it is fine"]);
  assertEquals(tokenize(`a "" b`), ["a", "", "b"]);
  assertEquals(tokenize(`say "a \\" b"`), ["say", 'a " b']);
  assertEquals(tokenize("   "), []);
});

Deno.test("flags parse in all four forms", () => {
  assertEquals(
    extractFlags(["run", "--profile", "coding", "--force", "--cwd=/tmp", "--no-color"]),
    {
      tokens: ["run"],
      flags: { profile: "coding", force: true, cwd: "/tmp", color: false },
    },
  );
});

Deno.test("declared boolean flags do not swallow the next token", () => {
  assertEquals(
    extractFlags(["--force", "target"], new Set(["force"])),
    { tokens: ["target"], flags: { force: true } },
  );
  // Without the declaration, the same input reads the value.
  assertEquals(
    extractFlags(["--force", "target"]),
    { tokens: [], flags: { force: "target" } },
  );
});

Deno.test("-- stops flag parsing", () => {
  assertEquals(
    extractFlags(["--a", "1", "--", "--not-a-flag"]),
    { tokens: ["--not-a-flag"], flags: { a: "1" } },
  );
});

Deno.test("isCommand distinguishes commands from prose", () => {
  assertEquals(isCommand("/help"), true);
  assertEquals(isCommand("/"), false);
  assertEquals(isCommand("//comment"), false);
  assertEquals(isCommand("what/about/paths"), false);
});

// ── Registry ──────────────────────────────────────────────────────────────────

function registry(): { ctx: Context; commands: Commands } {
  const ctx = Context.create();
  return { ctx, commands: new Commands(ctx) };
}

const skillSpec = (log: string[]): CommandSpec => ({
  name: "skill",
  description: "Manage skills",
  subcommands: [
    {
      name: "add",
      description: "Add a skill",
      args: [{ name: "name", description: "Skill name", required: true }],
      run: ({ args, flags }) => {
        log.push(`add ${args.join(",")} ${JSON.stringify(flags)}`);
        return Promise.resolve({ kind: "message", text: `added ${args[0]}` });
      },
    },
    {
      name: "list",
      description: "List skills",
      run: () => Promise.resolve({ kind: "message", text: "one, two" }),
    },
  ],
});

Deno.test("parse walks the subcommand tree", () => {
  const { commands } = registry();
  commands.register(skillSpec([]));

  const parsed = commands.parse("/skill add brainstorm --force");
  assert(parsed);
  assertEquals(parsed.path, ["skill", "add"]);
  assertEquals(parsed.args, ["brainstorm"]);
  assertEquals(parsed.flags, { force: true });
});

Deno.test("parse stops at an unknown subcommand and treats it as an argument", () => {
  const { commands } = registry();
  commands.register(skillSpec([]));
  const parsed = commands.parse("/skill mystery");
  assert(parsed);
  assertEquals(parsed.path, ["skill"]);
  assertEquals(parsed.args, ["mystery"]);
});

Deno.test("a group with no run lists its subcommands", async () => {
  const { commands } = registry();
  commands.register(skillSpec([]));
  const outcome = await commands.execute("/skill", "s1");
  assert(outcome.kind === "message");
  assertStringIncludes(outcome.text, "add");
  assertStringIncludes(outcome.text, "list");
});

Deno.test("a missing required argument is reported, not thrown", async () => {
  const { commands } = registry();
  commands.register(skillSpec([]));
  const outcome = await commands.execute("/skill add", "s1");
  assert(outcome.kind === "message");
  assertStringIncludes(outcome.text, "<name>");
});

Deno.test("a throwing handler becomes a message", async () => {
  const { commands } = registry();
  commands.register({
    name: "boom",
    description: "Throws",
    run: () => Promise.reject(new Error("kaboom")),
  });
  const outcome = await commands.execute("/boom", "s1");
  assert(outcome.kind === "message");
  assertStringIncludes(outcome.text, "kaboom");
});

Deno.test("an unknown command suggests /help", async () => {
  const { commands } = registry();
  const outcome = await commands.execute("/nope", "s1");
  assert(outcome.kind === "message");
  assertStringIncludes(outcome.text, "/help");
});

Deno.test("registration is revertible and restores what it shadowed", () => {
  const { commands } = registry();
  const first: CommandSpec = { name: "dup", description: "first" };
  const second: CommandSpec = { name: "dup", description: "second" };

  const undoFirst = commands.register(first);
  const undoSecond = commands.register(second);
  assertEquals(commands.get("dup")?.description, "second");

  undoSecond();
  assertEquals(commands.get("dup")?.description, "first");
  undoFirst();
  assertEquals(commands.get("dup"), undefined);
});

// ── Completion (drives the slash popup, §12.3) ────────────────────────────────

Deno.test("completion offers command names, then subcommands, then arguments", async () => {
  const { commands } = registry();
  commands.register(skillSpec([]));
  commands.register({
    name: "session",
    description: "Manage sessions",
    subcommands: [{ name: "list", description: "List" }],
  });
  commands.register({
    name: "open",
    description: "Open a file",
    args: [{
      name: "path",
      description: "File",
      complete: () => Promise.resolve(["alpha.ts", "beta.ts"]),
    }],
  });

  assertEquals(await commands.complete("/s", "s1"), ["/session", "/skill"]);
  assertEquals(await commands.complete("/skill ", "s1"), ["add", "list"]);
  assertEquals(await commands.complete("/skill l", "s1"), ["list"]);
  assertEquals(await commands.complete("/open a", "s1"), ["alpha.ts"]);
  assertEquals(await commands.complete("/open ", "s1"), ["alpha.ts", "beta.ts"]);
});

Deno.test("completion of a non-command is empty", async () => {
  const { commands } = registry();
  assertEquals(await commands.complete("hello", "s1"), []);
});

Deno.test("a failing completion callback yields no suggestions", async () => {
  const { commands } = registry();
  commands.register({
    name: "flaky",
    description: "x",
    args: [{ name: "a", description: "a", complete: () => Promise.reject(new Error("nope")) }],
  });
  assertEquals(await commands.complete("/flaky ", "s1"), []);
});
