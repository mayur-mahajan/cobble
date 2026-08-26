#!/usr/bin/env -S deno run -A
/**
 * Capture the README screenshot from the real app.
 *
 * Boots the harness with a scripted mock provider, plays one turn that ends in a
 * tool call, and photographs the result — so the image in the README is always
 * something the app actually rendered, not a mockup that drifted.
 *
 * Run: `deno run -A scripts/screenshot.ts [out.png]`
 */

import { dirname, fromFileUrl, join } from "@std/path";
import { MODEL, sendMessage, startE2E, waitFor } from "../apps/desktop/test/e2e/harness.ts";

const ROOT = dirname(dirname(fromFileUrl(import.meta.url)));
const out = Deno.args[0] ?? join(ROOT, "docs", "screenshot.png");

const ctx = await startE2E([
  {
    parts: [
      {
        kind: "text",
        text:
          "The kernel is ~500 lines: `Context` resolves services through a Proxy, `Fiber` owns one " +
          "plugin's lifecycle, and `Effect` makes every registration revertible.\n\nLet me check " +
          "what the tool registry looks like.",
      },
      {
        kind: "tool-call",
        toolName: "grep",
        args: { pattern: "interface ToolRegistry", path: "packages/loop" },
      },
    ],
  },
  {
    parts: [{
      kind: "text",
      text:
        "`ToolRegistry.register` returns a disposer, so unloading a plugin removes its tools with " +
        "no cleanup code of its own.",
    }],
  },
]);

try {
  await ctx.page.setViewportSize({ width: 1440, height: 900 });

  // The session runs in this repository, so the scripted `grep` actually finds
  // something — a screenshot of a tool that found nothing sells the wrong thing.
  const session = await ctx.app.ctx.sessions.create({
    profile: "general",
    model: MODEL,
    cwd: ROOT,
    title: "How does the plugin kernel work?",
  });
  const selector = `[data-session-id=${JSON.stringify(session.id)}]`;
  // The sidebar learns about the session from an `invalidate` frame, so wait for
  // the row rather than assuming it is there.
  await waitFor(ctx.page, `document.querySelector('${selector}')`, { label: "the session row" });
  await ctx.page.evaluate(`document.querySelector('${selector}')?.click()`);
  await waitFor(ctx.page, `document.querySelector("textarea")`, { label: "the composer" });

  await sendMessage(ctx.page, "How does the plugin kernel work?");

  await waitFor(
    ctx.page,
    `document.querySelector("main")?.innerText.includes("no cleanup code")`,
    { label: "the second reply", timeoutMs: 20_000 },
  );

  // Expand the tool card: a collapsed one says less about what the app does.
  await ctx.page.evaluate(
    `document.querySelector('[data-tool="grep"]')?.click()`,
  );
  // Open the skills rail so the screenshot shows the third column.
  await ctx.page.evaluate(
    `document.querySelector('button[aria-label="Skills"]')?.click()`,
  );
  await waitFor(ctx.page, `document.querySelector(".rail")`, { label: "the rail" });

  const bytes = await ctx.page.screenshot();
  await Deno.mkdir(dirname(out), { recursive: true });
  await Deno.writeFile(out, bytes);
  console.log(`wrote ${out} (${(bytes.byteLength / 1024).toFixed(0)} KB)`);
} finally {
  await ctx.close();
}
