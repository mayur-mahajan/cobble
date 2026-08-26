import { assertEquals, assertStringIncludes } from "@std/assert";
import { boot } from "../main.ts";

Deno.test({
  name: "the app boots, serves its shell, and reports meta",
  fn: async () => {
    const home = await Deno.makeTempDir({ prefix: "cobble-smoke-" });
    const { url, shutdown } = await boot({
      home,
      announce: false,
      plugins: { credentials: { backend: "file" } },
    });
    try {
      const shell = await fetch(url);
      assertEquals(shell.headers.get("content-type"), "text/html; charset=utf-8");
      assertStringIncludes(await shell.text(), "Cobble");

      const meta = await (await fetch(`${url}/api/meta`)).json();
      assertEquals(meta.name, "Cobble");
      assertEquals(meta.home, home);
    } finally {
      await shutdown();
      await Deno.remove(home, { recursive: true });
    }
  },
  sanitizeResources: false,
  sanitizeOps: false,
});
