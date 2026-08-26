import { assertEquals } from "@std/assert";
import { NAME } from "../mod.ts";

Deno.test("@cobble/loop exports its name", () => {
  assertEquals(NAME, "@cobble/loop");
});
