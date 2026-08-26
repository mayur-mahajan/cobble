/**
 * Native folder picker (§13.1 support).
 *
 * The panel itself cannot be driven from a test — it waits for a person — so
 * what is tested is everything around it: the escaping that builds the script,
 * and the refusal that tells a caller to fall back to a typed path.
 */

import { assertEquals, assertRejects } from "@std/assert";
import { chooseFolder, DialogUnavailable, psQuote, quote } from "../mod.ts";

Deno.test("AppleScript strings are escaped, so a quote in a path cannot break out", () => {
  assertEquals(quote("Choose a folder"), '"Choose a folder"');
  assertEquals(quote('say "hi"'), '"say \\"hi\\""');
  assertEquals(quote("back\\slash"), '"back\\\\slash"');
});

Deno.test("PowerShell strings double their single quotes", () => {
  assertEquals(psQuote("plain"), "'plain'");
  assertEquals(psQuote("it's"), "'it''s'");
});

Deno.test("a platform with no picker refuses, rather than hanging or lying", async () => {
  const error = await assertRejects(
    () => chooseFolder({}, "aix" as typeof Deno.build.os),
    DialogUnavailable,
  );
  // The message is shown to a person, so it must name the platform.
  assertEquals(error.message.includes("aix"), true);
});
