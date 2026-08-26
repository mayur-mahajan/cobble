import { assertEquals } from "@std/assert";
import { NAME } from "../mod.ts";

Deno.test("@cobble/ai exports its name", () => {
  assertEquals(NAME, "@cobble/ai");
});
