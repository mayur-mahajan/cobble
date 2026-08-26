import { assertEquals } from "@std/assert";
import { NAME } from "../mod.ts";

Deno.test("@cobble/agent exports its name", () => {
  assertEquals(NAME, "@cobble/agent");
});
