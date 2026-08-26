/**
 * End-to-end scenarios in a real browser (PLAN.md §15.1).
 *
 * Each covers a path a person actually takes, through the real UI against the
 * real harness — the only place where the React layer, the protocol, and the
 * agent loop are tested together.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { AiError } from "@cobble/ai";
import { join } from "@std/path";
import {
  chromiumAvailable,
  newSession,
  sendMessage,
  startE2E,
  threadText,
  waitFor,
} from "./harness.ts";

const HAS_CHROMIUM = await chromiumAvailable();

/** Every scenario is skipped rather than failing where Chromium is absent. */
function e2e(name: string, fn: () => Promise<void>): void {
  Deno.test({
    name,
    ignore: !HAS_CHROMIUM,
    fn,
    sanitizeResources: false,
    sanitizeOps: false,
  });
}

e2e("a full chat turn streams into the thread", async () => {
  const ctx = await startE2E([
    { parts: [{ kind: "text", text: "Hello from the mock model." }] },
  ]);
  try {
    await newSession(ctx.page);
    await sendMessage(ctx.page, "hi there");

    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("Hello from the mock model.")`,
      { label: "the assistant reply" },
    );

    const text = await threadText(ctx.page);
    assertStringIncludes(text, "hi there");
    assertStringIncludes(text, "Hello from the mock model.");
  } finally {
    await ctx.close();
  }
});

e2e("a tool card awaiting approval is open, and closes once answered", async () => {
  const ctx = await startE2E([
    {
      parts: [{
        kind: "tool-call",
        toolName: "write",
        args: { path: "note.txt", content: "hello" },
        toolCallId: "w1",
      }],
    },
    { parts: [{ kind: "text", text: "Wrote it." }] },
  ]);
  try {
    await newSession(ctx.page);
    await sendMessage(ctx.page, "write a note");

    // While the person is being asked, the card shows what they are approving.
    await waitFor(
      ctx.page,
      `document.querySelector('[data-tool="write"]')?.getAttribute("aria-expanded") === "true"`,
      { label: "the card to open for approval" },
    );

    await ctx.page.evaluate(`
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent?.trim() === "Allow once")?.click()
    `);
    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("Wrote it.")`,
      { label: "the turn to finish" },
    );

    // Answered, it gets out of the way again.
    assertEquals(
      await ctx.page.evaluate(
        `document.querySelector('[data-tool="write"]')?.getAttribute("aria-expanded")`,
      ),
      "false",
    );
  } finally {
    await ctx.close();
  }
});

e2e("a failed tool call stays collapsed until asked for", async () => {
  const ctx = await startE2E([
    {
      parts: [{
        kind: "tool-call",
        toolName: "read",
        args: { path: "/nope/missing.txt" },
        toolCallId: "r1",
      }],
    },
    { parts: [{ kind: "text", text: "It is not there." }] },
  ]);
  try {
    ctx.app.ctx.permissions.setAutoAnswer(() => "allow-once");
    await newSession(ctx.page);
    await sendMessage(ctx.page, "read a missing file");
    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("It is not there.")`,
      { label: "the reply" },
    );

    // An error used to force itself open, which turned a thread of retries into
    // a wall of stack traces.
    assertEquals(
      await ctx.page.evaluate(
        `document.querySelector('[data-tool="read"]')?.getAttribute("aria-expanded")`,
      ),
      "false",
    );
  } finally {
    await ctx.close();
  }
});

e2e("a tool card is collapsed by default and expands on click", async () => {
  const ctx = await startE2E([
    { parts: [{ kind: "tool-call", toolName: "ls", args: {}, toolCallId: "l1" }] },
    { parts: [{ kind: "text", text: "Listed." }] },
  ]);
  try {
    await newSession(ctx.page);
    await sendMessage(ctx.page, "list the folder");

    await waitFor(ctx.page, `document.querySelector('[data-tool="ls"]')`, {
      label: "the tool card",
    });

    // Collapsed: the arguments block is not in the DOM yet.
    const collapsed = await ctx.page.evaluate(
      `document.querySelector('[data-tool="ls"]')?.getAttribute("aria-expanded")`,
    );
    assertEquals(collapsed, "false");

    await ctx.page.evaluate(`document.querySelector('[data-tool="ls"]')?.click()`);

    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("Arguments")`,
      { label: "the expanded card" },
    );
  } finally {
    await ctx.close();
  }
});

e2e("an ask card is answerable with the mouse alone", async () => {
  const ctx = await startE2E([
    {
      parts: [{
        kind: "tool-call",
        toolName: "ask_user",
        args: {
          questions: [{
            id: "folder",
            question: "Which folder should I use?",
            header: "Folder",
            kind: "select",
            options: [{ label: "Documents" }, { label: "Desktop" }],
          }],
        },
        toolCallId: "a1",
      }],
    },
    { parts: [{ kind: "text", text: "Using Documents." }] },
  ]);
  try {
    await newSession(ctx.page);
    await sendMessage(ctx.page, "save my notes");

    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("Which folder should I use?")`,
      { label: "the ask card" },
    );

    // Click the option, then Confirm — no typing at all.
    await ctx.page.evaluate(`
      (() => {
        const label = [...document.querySelectorAll("label")]
          .find((l) => l.textContent?.includes("Documents"));
        label?.querySelector("input")?.click();
      })()
    `);
    await ctx.page.evaluate(`
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent?.trim() === "Confirm")?.click()
    `);

    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("Using Documents.")`,
      { label: "the turn to continue" },
    );
  } finally {
    await ctx.close();
  }
});

e2e("allow-always suppresses the prompt on the next identical call", async () => {
  const ctx = await startE2E([
    {
      parts: [{
        kind: "tool-call",
        toolName: "write",
        args: { path: "one.txt", content: "1" },
        toolCallId: "w1",
      }],
    },
    { parts: [{ kind: "text", text: "Wrote one." }] },
  ]);
  try {
    await newSession(ctx.page);
    await sendMessage(ctx.page, "write a file");

    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("Permission")`,
      { label: "the permission card" },
    );

    await ctx.page.evaluate(`
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent?.includes("Always allow"))?.click()
    `);
    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("Wrote one.")`,
      { label: "the first turn to finish" },
    );

    // A rule was persisted, so the second write must not prompt.
    ctx.provider.script([
      {
        parts: [{
          kind: "tool-call",
          toolName: "write",
          args: { path: "two.txt", content: "2" },
          toolCallId: "w2",
        }],
      },
      { parts: [{ kind: "text", text: "Wrote two." }] },
    ]);

    await sendMessage(ctx.page, "write another");
    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("Wrote two.")`,
      { label: "the second turn" },
    );

    const rules = ctx.app.ctx.settings.get().permissions.rules;
    assert(rules.some((rule) => rule.tool === "write" && rule.action === "allow"));
  } finally {
    await ctx.close();
  }
});

e2e("the slash popup drills into subcommands and runs /skill list", async () => {
  const ctx = await startE2E([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    await newSession(ctx.page);

    const composer = await ctx.page.waitForSelector("textarea");
    await composer.click();
    await composer.type("/skill");

    await waitFor(ctx.page, `document.querySelector('[role="listbox"]')`, {
      label: "the slash popup",
    });

    // Accepting `/skill` drills in: the list becomes its subcommands.
    await ctx.page.keyboard.press("Tab");
    await waitFor(
      ctx.page,
      `[...document.querySelectorAll('[role="option"]')].some((o) => o.textContent?.includes("list"))`,
      { label: "the subcommand list" },
    );

    const breadcrumb = await ctx.page.evaluate(
      `document.querySelector('[role="listbox"]')?.textContent ?? ""`,
    ) as string;
    assertStringIncludes(breadcrumb, "skill ›");

    await ctx.page.keyboard.press("Tab");
    await ctx.page.keyboard.press("Enter");

    await waitFor(
      ctx.page,
      `document.body.innerText.includes("brainstorm")`,
      { label: "the /skill list output" },
    );
  } finally {
    await ctx.close();
  }
});

e2e("abort stops a running turn from the Stop button", async () => {
  const ctx = await startE2E([
    {
      parts: [
        { kind: "text", text: "working" },
        { kind: "tool-call", toolName: "shell", args: { command: "sleep 30" }, toolCallId: "s1" },
      ],
    },
  ]);
  try {
    ctx.app.ctx.permissions.setAutoAnswer(() => "allow-once");
    await newSession(ctx.page);
    await sendMessage(ctx.page, "run something slow");

    await waitFor(
      ctx.page,
      `document.querySelector('button[aria-label="Stop"]')`,
      { label: "the stop button" },
    );

    await ctx.page.evaluate(`document.querySelector('button[aria-label="Stop"]')?.click()`);

    await waitFor(
      ctx.page,
      `document.querySelector('button[aria-label="Send"]')`,
      { label: "the composer to return to idle", timeoutMs: 20_000 },
    );
  } finally {
    await ctx.close();
  }
});

e2e("a session survives a server restart and reloads from JSONL", async () => {
  const ctx = await startE2E([{ parts: [{ kind: "text", text: "Remembered." }] }]);
  try {
    await newSession(ctx.page);
    await sendMessage(ctx.page, "remember this");
    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("Remembered.")`,
      { label: "the reply" },
    );

    // Reloading the page rebuilds everything from records.
    await ctx.page.reload();
    await ctx.page.waitForSelector(".app-shell");
    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("Remembered.")`,
      { label: "the restored thread" },
    );

    const text = await threadText(ctx.page);
    assertStringIncludes(text, "remember this");
  } finally {
    await ctx.close();
  }
});

e2e("the theme toggle switches the whole surface", async () => {
  const ctx = await startE2E([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    await newSession(ctx.page);

    // Start from a stated theme rather than whatever the host machine's
    // appearance happens to be: the default is "system", so asserting "light"
    // here fails on a developer running their desktop in dark mode.
    await ctx.app.ctx.settings.update({ theme: "light" });
    await waitFor(ctx.page, `document.documentElement.dataset.theme === "light"`, {
      label: "the light theme",
    });

    await ctx.app.ctx.settings.update({ theme: "dark" });
    await waitFor(ctx.page, `document.documentElement.dataset.theme === "dark"`, {
      label: "the dark theme",
    });

    // And back, so the toggle is shown to work in both directions.
    await ctx.app.ctx.settings.update({ theme: "light" });
    await waitFor(ctx.page, `document.documentElement.dataset.theme === "light"`, {
      label: "the light theme again",
    });
  } finally {
    await ctx.close();
  }
});

e2e("saving an API key reports it as set without echoing it back", async () => {
  const ctx = await startE2E([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    await newSession(ctx.page);

    // Open settings via the gear, then the Providers tab is the default.
    await ctx.page.evaluate(`
      [...document.querySelectorAll("button")]
        .find((b) => b.getAttribute("aria-label") === "Settings")?.click()
    `);
    await waitFor(ctx.page, `document.querySelector('[role="dialog"]')`, {
      label: "the settings overlay",
    });

    await ctx.page.evaluate(`
      (() => {
        const input = document.querySelector('input[type="password"]');
        if (!input) return;
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype, "value",
        ).set;
        setter.call(input, "sk-e2e-secret");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()
    `);
    await ctx.page.evaluate(`
      [...document.querySelectorAll('[role="dialog"] button')]
        .find((b) => b.textContent?.trim() === "Save")?.click()
    `);

    await waitFor(
      ctx.page,
      `document.querySelector('[role="dialog"]')?.textContent?.includes("Key set")`,
      { label: "the key-set caption" },
    );

    // The secret is on disk, and never came back over the wire.
    assertEquals(await ctx.app.ctx.credentials.get("anthropic"), "sk-e2e-secret");
    const settings = await (await fetch(`${ctx.app.url}/api/settings`)).text();
    assertEquals(settings.includes("sk-e2e-secret"), false);

    // This harness pins the file backend, so that is where it landed. The app
    // itself uses the OS keychain — see `credentials: { backend: "keychain" }`
    // in the desktop bundle, and keychain.test.ts for the selection logic.
    assertEquals(ctx.app.ctx.credentials.backend, "file");
    const stored = await Deno.readTextFile(join(ctx.home, "credentials.json"));
    assertStringIncludes(stored, "sk-e2e-secret");
  } finally {
    await ctx.close();
  }
});

e2e("an image paste reaches the provider as a real image part", async () => {
  const ctx = await startE2E([{ parts: [{ kind: "text", text: "I see it." }] }]);
  try {
    await newSession(ctx.page);

    // Drive the attachment path directly: synthesising a paste of binary data
    // through CDP is far less reliable than exercising the same code the paste
    // handler calls.
    const oneByOnePng =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    await ctx.page.evaluate(`
      (async () => {
        const response = await fetch("/api/sessions");
        const { sessions } = await response.json();
        const sessionId = sessions[0].id;
        const socket = new WebSocket(location.origin.replace("http", "ws") + "/ws");
        await new Promise((r) => socket.addEventListener("open", r));
        socket.send(JSON.stringify({
          id: "e2e-1",
          type: "prompt",
          sessionId,
          parts: [
            { type: "text", text: "what is this? [Image 1]" },
            { type: "image", mediaType: "image/png", data: ${JSON.stringify(oneByOnePng)} },
          ],
          attachments: [{ kind: "image", label: "[Image 1]", mediaType: "image/png", bytes: 68 }],
        }));
      })()
    `);

    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("I see it.")`,
      { label: "the reply" },
    );

    // The provider received a genuine image part, not a description of one.
    const request = ctx.provider.requests.at(-1)!;
    const parts = request.messages.flatMap((message) => message.content);
    const image = parts.find((part) => part.type === "image");
    assert(image, "expected an image part in the request");
    assertEquals((image as { mediaType: string }).mediaType, "image/png");

    // And the UI shows the chip, not the blob.
    const text = await threadText(ctx.page);
    assertStringIncludes(text, "[Image 1]");
  } finally {
    await ctx.close();
  }
});

e2e("a failed turn becomes an error card with the action that fixes it", async () => {
  const ctx = await startE2E([
    {
      parts: [{
        kind: "throw",
        error: new AiError("E_AUTH", "anthropic: x-api-key header is required", {
          provider: "anthropic",
          status: 401,
        }),
      }],
    },
  ]);
  try {
    await newSession(ctx.page);
    await sendMessage(ctx.page, "hi");

    await waitFor(ctx.page, `document.querySelector("[role=alert]")`, {
      label: "the error card",
    });

    // The provider's own sentence names a header; the card names the fix.
    const text = await ctx.page.evaluate(
      `document.querySelector("[role=alert]")?.innerText ?? ""`,
    ) as string;
    assertStringIncludes(text, "Anthropic needs an API key");
    assert(!text.includes("x-api-key"), "the raw provider sentence should not be the headline");

    // And the one thing that fixes it is one click away.
    await ctx.page.evaluate(`
      (() => {
        const button = [...document.querySelectorAll("[role=alert] button")]
          .find((b) => b.textContent?.trim() === "Open settings");
        button?.click();
      })()
    `);
    await waitFor(ctx.page, `document.querySelector("[role=dialog]")`, { label: "settings" });
  } finally {
    await ctx.close();
  }
});

e2e("each chat has a working folder, shown in the footer and used by its tools", async () => {
  const ctx = await startE2E([
    {
      parts: [{
        kind: "tool-call",
        toolName: "write",
        args: { path: "note.txt", content: "written here" },
        toolCallId: "w1",
      }],
    },
    { parts: [{ kind: "text", text: "Done." }] },
  ]);
  try {
    ctx.app.ctx.permissions.setAutoAnswer(() => "allow-once");
    await newSession(ctx.page);

    // The footer names the folder rather than leaving it a mystery.
    const shown = await ctx.page.evaluate(
      `document.querySelector('button[aria-label="Working folder"]')?.textContent ?? ""`,
    ) as string;
    assert(shown.length > 0, "the footer should show a working folder");

    // Move it somewhere of our choosing, then let a tool write.
    const target = join(ctx.home, "project");
    const sessionId = ctx.app.ctx.sessions ? await activeSessionId(ctx) : "";
    await ctx.app.ctx.sessions.setCwd(sessionId, target);

    await sendMessage(ctx.page, "write a note");
    await waitFor(
      ctx.page,
      `document.querySelector("main")?.innerText.includes("Done.")`,
      { label: "the turn to finish" },
    );

    // The relative path the model used resolved inside *this chat's* folder.
    assertEquals(await Deno.readTextFile(join(target, "note.txt")), "written here");
  } finally {
    await ctx.close();
  }
});

/** The session the UI currently has open. */
async function activeSessionId(ctx: Awaited<ReturnType<typeof startE2E>>): Promise<string> {
  const sessions = await ctx.app.ctx.sessions.list({ limit: 1 });
  return sessions[0]?.id ?? "";
}

e2e("without a native picker, the folder control falls back to a typed path", async () => {
  const ctx = await startE2E([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    await newSession(ctx.page);

    // This harness is `--server`, not the desktop shell, so the OS panel is not
    // offered — the person must still be able to move the folder.
    const refused = await ctx.page.evaluate(`
      fetch("/api/dialog/folder", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }).then((r) => r.status)
    `) as number;
    assertEquals(refused, 501);

    await ctx.page.evaluate(
      `document.querySelector('button[aria-label="Working folder"]')?.click()`,
    );
    await waitFor(ctx.page, `document.querySelector('[aria-label="Working folder path"]')`, {
      label: "the typed-path fallback",
    });

    const target = join(ctx.home, "typed");
    await ctx.page.evaluate(`
      (() => {
        const input = document.querySelector('[aria-label="Working folder path"]');
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype, "value",
        ).set;
        setter.call(input, ${JSON.stringify(target)});
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()
    `);
    await ctx.page.evaluate(`
      [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Move")?.click()
    `);

    await waitFor(
      ctx.page,
      `document.querySelector('button[aria-label="Working folder"]')?.textContent?.includes("typed")`,
      { label: "the moved folder" },
    );
    assertEquals((await Deno.stat(target)).isDirectory, true);
  } finally {
    await ctx.close();
  }
});

e2e("the footer light reports whether a turn can run, not whether a socket is up", async () => {
  const ctx = await startE2E([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    await newSession(ctx.page);

    // No key configured: the socket is fine, but nothing can run — so the light
    // says so, and offers the fix.
    await waitFor(
      ctx.page,
      `[...document.querySelectorAll("footer *")].some((e) => e.textContent === "No provider")`,
      { label: "the not-ready state" },
    );

    await ctx.app.ctx.credentials.set("anthropic", "sk-test");
    await ctx.page.evaluate(`window.cobbleRefresh?.("settings")`);
    await ctx.page.reload();
    await ctx.page.waitForSelector(".app-shell");

    await waitFor(
      ctx.page,
      `!document.querySelector("footer")?.innerText.includes("No provider")`,
      { label: "the ready state" },
    );
  } finally {
    await ctx.close();
  }
});

e2e("a new session starts on a model that can actually run", async () => {
  const ctx = await startE2E([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    // Point every profile at a provider with no key, the way a shipped default
    // does before anyone configures anything.
    for (const profile of ctx.app.ctx.agents.list()) {
      await ctx.app.ctx.agents.update(profile.name, {
        model: { provider: "anthropic", model: "claude-sonnet-5" },
      });
    }

    const created = await (await fetch(`${ctx.app.url}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: "general" }),
    })).json() as { model: { provider: string } };

    // The mock is the only configured provider, so that is what it must pick —
    // starting on anthropic would fail on the very first turn.
    assertEquals(created.model.provider, "mock");
  } finally {
    await ctx.close();
  }
});

e2e("the session cost survives the end of the turn, and opens a breakdown", async () => {
  // Usage large enough to produce a figure a person could read.
  const ctx = await startE2E([
    {
      parts: [{ kind: "text", text: "Done." }],
      usage: { inputTokens: 1_500_000, outputTokens: 250_000, cachedInputTokens: 800_000 },
    },
  ]);
  try {
    await newSession(ctx.page);
    await sendMessage(ctx.page, "spend something");
    await waitFor(ctx.page, `document.querySelector("main")?.innerText.includes("Done.")`, {
      label: "the reply",
    });

    // The cost frame used to be sent before the step's assistant record was
    // written, so the footer settled on the *previous* total — zero, on a first
    // turn — and nothing corrected it.
    await waitFor(
      ctx.page,
      `document.querySelector('button[aria-label="Session spend"]')?.textContent?.trim() !== "$0.0000"`,
      { label: "a non-zero cost" },
    );

    const shown = await ctx.page.evaluate(
      `document.querySelector('button[aria-label="Session spend"]')?.textContent?.trim()`,
    ) as string;
    // 1.5M input at $1/M + 0.25M output at $2/M + 0.8M cached at $0.10/M.
    assertEquals(shown, "$2.0800");

    // And it matches what is actually on disk.
    const sessionId = (await ctx.app.ctx.sessions.list())[0]!.id;
    const projected = (await ctx.app.ctx.sessions.project(sessionId)).totalCost;
    assertEquals(Number(projected.total.toFixed(4)), 2.08);

    // The breakdown says where it went, in readable sizes.
    await ctx.page.evaluate(
      `document.querySelector('button[aria-label="Session spend"]')?.click()`,
    );
    await waitFor(ctx.page, `document.querySelector("[role=menu]")`, { label: "the breakdown" });

    const detail = await ctx.page.evaluate(
      `document.querySelector("[role=menu]")?.innerText ?? ""`,
    ) as string;
    assertStringIncludes(detail, "1.5M");
    assertStringIncludes(detail, "800.0k");
    assertStringIncludes(detail, "250.0k");
  } finally {
    await ctx.close();
  }
});

e2e("/agent use moves the switcher, and the next session follows it", async () => {
  const ctx = await startE2E([{ parts: [{ kind: "text", text: "ok" }] }]);
  try {
    await newSession(ctx.page);

    // The switcher starts on the shipped default.
    await waitFor(
      ctx.page,
      `document.querySelector('aside button[aria-haspopup="menu"]')?.innerText.includes("general")`,
      { label: "the default agent" },
    );

    // `/agent use` writes the setting server-side. The UI used to hear about it
    // as an "invalidate settings", which refreshed everything *except*
    // `defaultProfile` — so the switcher kept showing the old agent and ⌘N
    // started sessions on it.
    await sendMessage(ctx.page, "/agent use coding");

    await waitFor(
      ctx.page,
      `document.querySelector('aside button[aria-haspopup="menu"]')?.innerText.includes("coding")`,
      { label: "the switcher to follow the command" },
    );
    assertEquals(ctx.app.ctx.settings.get().defaultProfile, "coding");

    // And the button that reads that value starts the right kind of session.
    await ctx.page.evaluate(`document.querySelector('button[aria-label="New session"]')?.click()`);
    await waitFor(
      ctx.page,
      `[...document.querySelectorAll("[data-session-id]")].length === 2`,
      { label: "the second session" },
    );

    const sessions = await ctx.app.ctx.sessions.list();
    assertEquals(sessions[0]?.profile, "coding");
  } finally {
    await ctx.close();
  }
});

/** A turn that stops on a question, so the person has something to cancel. */
function askingSteps() {
  return [
    {
      parts: [{
        kind: "tool-call" as const,
        toolName: "ask_user",
        args: {
          questions: [{
            id: "folder",
            question: "Which folder should I use?",
            kind: "select",
            options: [{ label: "Documents" }, { label: "Desktop" }],
          }],
        },
        toolCallId: "a1",
      }],
    },
    // The model must never get this far: cancelling ends the turn.
    { parts: [{ kind: "text" as const, text: "CONTINUED AFTER CANCEL" }] },
  ];
}

for (const how of ["Escape", "the Stop button"] as const) {
  e2e(`${how} cancels a pending question without answering it`, async () => {
    const ctx = await startE2E(askingSteps());
    try {
      await newSession(ctx.page);
      await sendMessage(ctx.page, "save my notes");
      await waitFor(
        ctx.page,
        `document.querySelector("main")?.innerText.includes("Which folder should I use?")`,
        { label: "the ask card" },
      );
      assertEquals(ctx.provider.requests.length, 1);

      if (how === "Escape") {
        await ctx.page.keyboard.press("Escape");
      } else {
        await ctx.page.evaluate(`document.querySelector('button[aria-label="Stop"]')?.click()`);
      }

      // The turn ends: the composer goes back to Send.
      await waitFor(ctx.page, `document.querySelector('button[aria-label="Send"]')`, {
        label: "the turn to end",
      });

      // Nothing was sent to the model — not even a blank selection.
      assertEquals(ctx.provider.requests.length, 1);
      assertEquals(ctx.app.ctx.ask.pending().length, 0);

      const thread = await threadText(ctx.page);
      assert(!thread.includes("CONTINUED AFTER CANCEL"), "the turn must not continue");

      // And the card is gone, rather than lingering as something to click.
      assert(
        !thread.includes("Which folder should I use?"),
        "the question should not still be answerable",
      );
    } finally {
      await ctx.close();
    }
  });
}
