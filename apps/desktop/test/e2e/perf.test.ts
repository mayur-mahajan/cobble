/**
 * Performance pass (PLAN.md §15.3).
 *
 * A long-lived session is the realistic case, not the exception, so the thread
 * has to stay responsive with thousands of records behind it. This drives the
 * real UI against a 2k-record session and asserts the window actually bounds
 * what is mounted — a windowing bug is invisible until the day someone's
 * session is long enough to freeze the app.
 */

import { assert, assertEquals } from "@std/assert";
import { chromiumAvailable, MODEL, startE2E, waitFor } from "./harness.ts";

const HAS_CHROMIUM = await chromiumAvailable();

/** Records past 300 window to the last 200 (Thread.tsx). */
const WINDOW_SIZE = 200;
const TOTAL_TURNS = 1000; // one user + one assistant record each

Deno.test({
  name: "a 2k-record thread windows and stays interactive",
  ignore: !HAS_CHROMIUM,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const ctx = await startE2E([{ parts: [{ kind: "text", text: "ok" }] }]);
    try {
      const session = await ctx.app.ctx.sessions.create({ profile: "general", model: MODEL });

      // Seeded through the store, so this is the same JSONL the app reads back.
      for (let index = 0; index < TOTAL_TURNS; index++) {
        await ctx.app.ctx.sessions.append(session.id, {
          type: "user",
          message: { role: "user", content: [{ type: "text", text: `question ${index}` }] },
        });
        await ctx.app.ctx.sessions.append(session.id, {
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: `answer ${index}` }],
          },
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
          },
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          stepId: `step-${index}`,
        });
      }

      const records = await ctx.app.ctx.sessions.read(session.id);
      // 2000 turns plus the session-meta record the session opened with.
      assertEquals(records.length, TOTAL_TURNS * 2 + 1);

      const started = performance.now();
      await ctx.page.reload();
      await ctx.page.waitForSelector(".app-shell");

      // Open the seeded session from the sidebar.
      await waitFor(ctx.page, `document.querySelectorAll("aside button").length > 0`, {
        label: "the session list",
      });
      await ctx.page.evaluate(`
        (() => {
          const target = [...document.querySelectorAll("button")]
            .find((b) => b.dataset.sessionId === ${JSON.stringify(session.id)});
          target?.click();
        })()
      `);

      await waitFor(
        ctx.page,
        `document.querySelector("main")?.innerText.includes("answer ${TOTAL_TURNS - 1}")`,
        { label: "the newest record", timeoutMs: 20_000 },
      );
      const elapsedMs = performance.now() - started;

      // The window is what keeps this bounded: the oldest records are summarised
      // by a count, not mounted.
      const notShown = await ctx.page.evaluate(
        `document.querySelector("main")?.innerText.match(/(\\d+) earlier messages not shown/)?.[1] ?? ""`,
      ) as string;
      assertEquals(Number(notShown), records.length - WINDOW_SIZE);

      // Each visible record is one child of the thread grid; a handful of extras
      // (the hidden-count line, day dividers) ride along.
      const mounted = await ctx.page.evaluate(
        `document.querySelector("main [data-thread]")?.children.length ?? 0`,
      ) as number;
      assert(
        mounted > 0 && mounted <= WINDOW_SIZE + 8,
        `expected at most ${WINDOW_SIZE} mounted records, saw ${mounted}`,
      );

      // The oldest record is genuinely absent from the DOM, not merely hidden.
      // Scoped to the thread: the header carries the session title, which is
      // derived from that very first message.
      const hasOldest = await ctx.page.evaluate(
        `document.querySelector("main [data-thread]")?.innerText.includes("question 0") ?? false`,
      ) as boolean;
      assertEquals(hasOldest, false);

      // Generous, because CI machines are slow and this is a regression guard,
      // not a benchmark: an unwindowed 2k-record thread blows straight past it.
      assert(elapsedMs < 15_000, `thread took ${Math.round(elapsedMs)}ms to become readable`);

      // Still interactive: the composer accepts input after the big load.
      const composer = await ctx.page.waitForSelector("textarea", { timeout: 5000 });
      await composer.click();
      await composer.type("still here");
      assertEquals(
        await ctx.page.evaluate(`document.querySelector("textarea")?.value ?? ""`),
        "still here",
      );
    } finally {
      await ctx.close();
    }
  },
});
