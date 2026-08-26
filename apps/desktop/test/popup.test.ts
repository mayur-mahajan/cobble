/** Slash popup resolution (PLAN.md §12.3), tested without a browser. */

import { assert, assertEquals } from "@std/assert";
import { fuzzyMatch, popupTokens, walk } from "../ui/components/composer/CommandPopup.tsx";
import type { WireCommandSpec } from "../ui/lib/types.ts";

const COMMANDS: WireCommandSpec[] = [
  { name: "help", description: "List commands" },
  {
    name: "skill",
    description: "Manage skills",
    subcommands: [
      { name: "list", description: "List installed skills" },
      { name: "show", description: "Print a skill's instructions" },
      { name: "new", description: "Scaffold a skill" },
    ],
  },
  {
    name: "session",
    description: "Manage sessions",
    subcommands: [{ name: "list", description: "x" }],
  },
];

Deno.test("fuzzy match is a subsequence, not a substring", () => {
  assertEquals(fuzzyMatch("sl", "session list"), true);
  assertEquals(fuzzyMatch("skl", "skill"), true);
  assertEquals(fuzzyMatch("", "anything"), true);
  assertEquals(fuzzyMatch("zzz", "skill"), false);
});

Deno.test("the command name is still being typed until a space follows it", () => {
  const a = popupTokens("/ski");
  assertEquals(walk(COMMANDS, a.tokens, a.trailingSpace).spec, undefined);

  const b = popupTokens("/skill ");
  assertEquals(walk(COMMANDS, b.tokens, b.trailingSpace).spec?.name, "skill");
});

Deno.test("a partially typed subcommand still resolves to its parent", () => {
  const { tokens, trailingSpace } = popupTokens("/skill li");
  const result = walk(COMMANDS, tokens, trailingSpace);
  assertEquals(result.spec?.name, "skill");
  assertEquals(result.path, ["skill"]);
  assertEquals(result.consumed, 1);
});

Deno.test("a fully typed subcommand resolves to the parent, so the match still lists", () => {
  const { tokens, trailingSpace } = popupTokens("/skill list");
  const result = walk(COMMANDS, tokens, trailingSpace);
  assertEquals(result.spec?.name, "skill");
  assert(result.spec?.subcommands?.some((s) => s.name === "list"));
  // `tokens.length - consumed <= 1` is what gates the subcommand list.
  assertEquals(tokens.length - result.consumed, 1);
});

Deno.test("past the subcommand, the walk descends into it", () => {
  const { tokens, trailingSpace } = popupTokens("/skill list ");
  const result = walk(COMMANDS, tokens, trailingSpace);
  assertEquals(result.path, ["skill", "list"]);
  assertEquals(result.spec?.name, "list");
});
