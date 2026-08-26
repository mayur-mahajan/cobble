import { assertEquals } from "@std/assert";
import { NAME } from "../mod.ts";

Deno.test("@cobble/core exports its name", () => {
  assertEquals(NAME, "@cobble/core");
});
