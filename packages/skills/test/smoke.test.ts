import { assertEquals } from "@std/assert";
import { NAME } from "../mod.ts";

Deno.test("@cobble/skills exports its name", () => {
  assertEquals(NAME, "@cobble/skills");
});
