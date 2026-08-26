import { assertEquals } from "@std/assert";
import { NAME } from "../mod.ts";

Deno.test("@cobble/kernel exports its name", () => {
  assertEquals(NAME, "@cobble/kernel");
});
