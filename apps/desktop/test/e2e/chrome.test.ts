/**
 * Desktop chrome (PLAN.md §12.1).
 *
 * The webview ships browser behaviour that a desktop app must not have. These
 * are cheap to break — one stray `overflow` or a new listener — and each one is
 * immediately noticeable, so they are asserted rather than trusted.
 */

import { assert, assertEquals } from "@std/assert";
import {
  chromiumAvailable,
  type E2EContext,
  newSession,
  sendMessage,
  startE2E,
  waitFor,
} from "./harness.ts";

const HAS_CHROMIUM = await chromiumAvailable();

function e2e(name: string, fn: () => Promise<void>): void {
  Deno.test({ name, ignore: !HAS_CHROMIUM, fn, sanitizeResources: false, sanitizeOps: false });
}

e2e("the surface does not rubber-band or scroll as a document", async () => {
  const ctx = await startE2E([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    await newSession(ctx.page);

    // Elastic overscroll is off everywhere, including the thread scroller.
    const overscroll = await ctx.page.evaluate(`
      (() => {
        const targets = [
          document.documentElement,
          document.body,
          document.querySelector("main [data-thread]")?.parentElement,
        ].filter(Boolean);
        return targets.map((el) => getComputedStyle(el).overscrollBehaviorY);
      })()
    `) as string[];
    assert(overscroll.length >= 3, "expected html, body, and the thread scroller");
    for (const value of overscroll) assertEquals(value, "none");

    // The document itself never scrolls — only the panes inside it do.
    const documentScrolls = await ctx.page.evaluate(
      `document.documentElement.scrollHeight > document.documentElement.clientHeight`,
    ) as boolean;
    assertEquals(documentScrolls, false);
  } finally {
    await ctx.close();
  }
});

e2e("right-click is inert outside text fields, and live inside them", async () => {
  const ctx = await startE2E([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    await newSession(ctx.page);

    // The thread area: the browser's own menu must not open.
    const onThread = await ctx.page.evaluate(`
      (() => {
        const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
        document.querySelector("main [data-thread]")?.dispatchEvent(event);
        return event.defaultPrevented;
      })()
    `) as boolean;
    assertEquals(onThread, true);

    // The composer: the OS editing menu is useful, so it is left alone.
    const onComposer = await ctx.page.evaluate(`
      (() => {
        const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
        document.querySelector("textarea")?.dispatchEvent(event);
        return event.defaultPrevented;
      })()
    `) as boolean;
    assertEquals(onComposer, false);
  } finally {
    await ctx.close();
  }
});

e2e("chrome is not selectable, but a reply is", async () => {
  const ctx = await startE2E([{ parts: [{ kind: "text", text: "A reply worth copying." }] }]);
  try {
    await newSession(ctx.page);
    await sendMessage(ctx.page, "hello");
    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("worth copying")`,
      { label: "the reply" },
    );

    const sidebar = await ctx.page.evaluate(
      `getComputedStyle(document.querySelector("aside")).userSelect`,
    ) as string;
    assertEquals(sidebar, "none");

    const thread = await ctx.page.evaluate(
      `getComputedStyle(document.querySelector("main [data-thread]")).userSelect`,
    ) as string;
    assertEquals(thread, "text");
  } finally {
    await ctx.close();
  }
});

e2e("a dropdown inside a scrolling panel is not clipped and does not scroll it", async () => {
  const ctx = await startE2E([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    await newSession(ctx.page);

    // Open the agents manager, which puts a Select inside a scrolling pane.
    await ctx.page.evaluate(`
      (() => {
        const settings = document.querySelector('button[aria-label="Settings"]');
        settings?.click();
      })()
    `);
    await waitFor(ctx.page, `document.querySelector("[role=dialog]")`, { label: "an overlay" });
    await ctx.page.evaluate(
      `document.querySelector('[role=dialog] button[aria-label="Close"]')?.click()`,
    );

    // Reach the agents manager the way a person does: the profile switcher,
    // then "Manage agents…".
    await ctx.page.evaluate(
      `document.querySelector('aside button[aria-haspopup="menu"]')?.click()`,
    );
    await waitFor(ctx.page, `document.querySelector("[role=menu]")`, {
      label: "the profile menu",
    });
    await ctx.page.evaluate(`
      (() => {
        const item = [...document.querySelectorAll("[role=menu] button")]
          .find((b) => b.textContent?.includes("Manage agents"));
        item?.click();
      })()
    `);
    await waitFor(ctx.page, `document.querySelector('[role=dialog] [aria-label="Model"]')`, {
      label: "the model select",
    });

    const before = await scrollTop(ctx.page);
    await ctx.page.evaluate(`document.querySelector('[aria-label="Model"]')?.click()`);
    await waitFor(ctx.page, `document.querySelector("[role=listbox]")`, { label: "the menu" });

    // Portalled to the document root, so no ancestor can clip it.
    const parentIsBody = await ctx.page.evaluate(
      `document.querySelector("[role=listbox]")?.parentElement === document.body`,
    ) as boolean;
    assertEquals(parentIsBody, true);

    // Entirely on screen.
    const fits = await ctx.page.evaluate(`
      (() => {
        const rect = document.querySelector("[role=listbox]").getBoundingClientRect();
        return rect.top >= 0 && rect.left >= 0 &&
          rect.bottom <= innerHeight && rect.right <= innerWidth;
      })()
    `) as boolean;
    assert(fits, "the menu should be fully inside the viewport");

    // And opening it did not push the form out from under the person.
    assertEquals(await scrollTop(ctx.page), before);
  } finally {
    await ctx.close();
  }
});

/** Scroll offset of the agents panel's content pane. */
function scrollTop(page: E2EContext["page"]): Promise<number> {
  return page.evaluate(`
    (() => {
      const panes = [...document.querySelectorAll("[role=dialog] div")]
        .filter((el) => el.scrollHeight > el.clientHeight);
      return panes[0]?.scrollTop ?? 0;
    })()
  `) as Promise<number>;
}

e2e("no message can make the thread scroll sideways", async () => {
  // A 400-character unbroken token — a hash, a base64 blob, a signed URL — is
  // the shape that breaks width containment, because a grid track sized `auto`
  // takes its min-content width from its widest child.
  const token = "a".repeat(400);
  const ctx = await startE2E([
    {
      parts: [
        { kind: "text", text: `Long token: ${token}` },
        {
          kind: "tool-call",
          toolName: "shell",
          args: { command: `echo ${token}` },
          toolCallId: "s1",
        },
      ],
    },
    { parts: [{ kind: "text", text: `Result ${token}` }] },
  ]);
  try {
    ctx.app.ctx.permissions.setAutoAnswer(() => "allow-once");
    await newSession(ctx.page);
    await sendMessage(ctx.page, `And in my own message: ${token}`);
    await waitFor(ctx.page, `document.querySelector('[data-tool="shell"]')`, {
      label: "the tool card",
    });
    await ctx.page.evaluate(`document.querySelector('[data-tool="shell"]')?.click()`);

    // Nothing in the thread may be wider than the box holding it, unless the box
    // handles the excess on purpose — `auto` scrolls it (a code block, a table)
    // and `hidden` clips it (a title truncated to an ellipsis). Only `visible`
    // lets content escape and push the layout sideways, which is the bug here.
    const overflowing = await ctx.page.evaluate(`
      JSON.stringify([...document.querySelectorAll("main *")]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .filter((el) => getComputedStyle(el).overflowX === "visible")
        .map((el) => el.tagName.toLowerCase() + ":" + el.scrollWidth + "/" + el.clientWidth))
    `) as string;
    assertEquals(overflowing, "[]");

    // And the window itself never gains a horizontal scrollbar.
    const page = await ctx.page.evaluate(
      `document.documentElement.scrollWidth <= innerWidth`,
    ) as boolean;
    assertEquals(page, true);
  } finally {
    await ctx.close();
  }
});
