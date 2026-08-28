/**
 * M4 "Done when" (PLAN.md §7.4): a headless script runs a multi-tool turn
 * against MockProvider with permissions in "ask" mode auto-answered, producing a
 * JSONL file whose projection round-trips.
 */

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { parseRecordLine } from "../mod.ts";
import { runHeadless } from "../examples/headless.ts";

async function workspace(): Promise<{ home: string; cwd: string; cleanup: () => Promise<void> }> {
  const home = await Deno.makeTempDir({ prefix: "cobble-headless-test-" });
  const cwd = join(home, "work");
  await Deno.mkdir(cwd, { recursive: true });
  await Deno.writeTextFile(join(cwd, "notes.md"), "- one idea\n- another\n");
  return {
    home,
    cwd,
    cleanup: () => Deno.remove(home, { recursive: true }),
  };
}

Deno.test("headless: a multi-tool turn is fully reconstructible from its JSONL", async () => {
  const w = await workspace();
  try {
    const result = await runHeadless({ home: w.home, cwd: w.cwd });

    // Every tool ran, in call order.
    assertEquals(result.toolNames, ["read", "ls", "write"]);

    // Read-only tools were auto-allowed; only the write needed a decision.
    assertEquals(result.permissionDecisions, ["allow-once"]);

    // The write actually happened.
    assertEquals(
      await Deno.readTextFile(join(w.cwd, "summary.md")),
      "# Summary\n\nOne idea.\n",
    );

    // The log parses cleanly, and the projection is derived only from it.
    const records = result.jsonl.trimEnd().split("\n").map(parseRecordLine);
    assert(records.every((r) => r !== undefined), "every line must be a valid record");

    const types = records.map((r) => r!.type);
    assertEquals(types[0], "session-meta");
    assert(types.includes("permission-request"));
    assert(types.includes("permission-answer"));
    assertEquals(types.filter((t) => t === "tool-call").length, 3);
    assertEquals(types.filter((t) => t === "tool-result").length, 3);

    // user → assistant(read+ls) → assistant(write) → assistant(text)
    assertEquals(
      result.messages.map((m) => (m as { role: string }).role),
      ["user", "assistant", "assistant", "assistant"],
    );
  } finally {
    await w.cleanup();
  }
});

Deno.test("headless: denying permissions stops the write but not the turn", async () => {
  const w = await workspace();
  try {
    const result = await runHeadless({ home: w.home, cwd: w.cwd, autoAnswer: "deny" });

    assertEquals(result.permissionDecisions, ["deny"]);
    // The file was never created.
    let exists = true;
    try {
      await Deno.stat(join(w.cwd, "summary.md"));
    } catch {
      exists = false;
    }
    assertEquals(exists, false);

    // The model still got a result it can act on, and the turn completed.
    const records = result.jsonl.trimEnd().split("\n").map((l) => parseRecordLine(l)!);
    const denied = records.find((r) => r.type === "tool-result" && r.result.isError === true);
    assert(denied, "the denied call must surface as an isError result");

    const turnEnd = records.filter((r) => r.type === "turn" && r.phase === "end");
    assertEquals(turnEnd.length, 1);
    assertEquals((turnEnd[0] as { reason?: string }).reason, "completed");
  } finally {
    await w.cleanup();
  }
});

Deno.test("headless: allow-always persists a rule to settings.json", async () => {
  const w = await workspace();
  try {
    await runHeadless({ home: w.home, cwd: w.cwd, autoAnswer: "allow-always" });

    const settings = JSON.parse(await Deno.readTextFile(join(w.home, "settings.json")));
    const rules = settings.permissions.rules as Array<Record<string, string>>;
    assertEquals(rules.length, 1);
    assertEquals(rules[0]!.tool, "write");
    assertEquals(rules[0]!.action, "allow");
    // Generalised to the containing directory, not the single file. The
    // specifier is a real resolved path, so its separator is the platform's.
    assert(/[/\\]\*\*$/.test(rules[0]!.specifier!), rules[0]!.specifier);
  } finally {
    await w.cleanup();
  }
});
