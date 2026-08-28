/**
 * E2E harness (PLAN.md §15.1).
 *
 * Runs the app in `--server` mode against a temp `COBBLE_HOME` with a scripted
 * MockProvider, and drives it with headless Chromium. Because `--server` is the
 * same code path as the desktop shell, this exercises the real app rather than
 * a stand-in.
 *
 * The scenarios are skipped rather than failed when their prerequisites are
 * missing — Chromium to drive, and a built `app.js` to drive it against — so
 * `deno task test` stays green on a machine, or a CI job, that has never run
 * `deno task bundle:ui`. The `e2e` job builds the bundle first, so that is the
 * one place they are guaranteed to actually execute.
 */

import { type Browser, launch, type Page } from "@astral/astral";
import { fromFileUrl } from "@std/path";
import { Catalog } from "@cobble/ai";
import { MOCK_CATALOG_YAML, MockProvider, type ScriptedStep } from "@cobble/ai/testing";
import { boot, type BootResult } from "../../main.ts";

export const MODEL = { provider: "mock", model: "mock-model" };

export interface E2EContext {
  app: BootResult;
  provider: MockProvider;
  browser: Browser;
  page: Page;
  home: string;
  close: () => Promise<void>;
}

/**
 * Launch options for every scenario. `CHROME_PATH` wins where it is set (CI
 * points it at the browser it installed); otherwise Astral finds a local one.
 */
function launchOptions() {
  const path = Deno.env.get("CHROME_PATH");
  return path ? { headless: true, path } : { headless: true };
}

/** True when a Chromium the harness can drive is present. */
async function chromiumAvailable(): Promise<boolean> {
  try {
    const browser = await launch(launchOptions());
    await browser.close();
    return true;
  } catch {
    return false;
  }
}

/**
 * True when the UI bundle the server serves has been built. Without it the page
 * loads an empty shell, and every scenario dies waiting for a selector that can
 * never appear — a 15s timeout per test that reads like a real regression.
 */
function bundleBuilt(): boolean {
  try {
    return Deno.statSync(fromFileUrl(new URL("../../static/app.js", import.meta.url))).isFile;
  } catch {
    return false;
  }
}

/** True when both prerequisites for driving the app in a browser are present. */
export async function e2eAvailable(): Promise<boolean> {
  return bundleBuilt() && await chromiumAvailable();
}

export async function startE2E(steps: ScriptedStep[]): Promise<E2EContext> {
  const home = await Deno.makeTempDir({ prefix: "cobble-e2e-" });
  const provider = new MockProvider(steps);

  const app = await boot({
    home,
    announce: false,
    plugins: {
      ai: { extraProviders: [{ provider }] },
      // Never the real login keychain: a test must not write to the developer's
      // machine, and the probe is a subprocess per run.
      credentials: { backend: "file" },
      extensions: { watch: false },
      skills: { watch: false },
      agents: { watch: false },
      cron: { autoStart: false },
    },
  });
  app.ctx.llm.catalog.upsert(Catalog.fromYaml(MOCK_CATALOG_YAML).list("mock"));

  // Sessions created through the UI take the *profile's* model, so the profile
  // is what has to point at the mock — exactly as a person picking a model
  // would leave it.
  for (const profile of app.ctx.agents.list()) {
    await app.ctx.agents.update(profile.name, { model: MODEL });
  }

  const browser = await launch(launchOptions());
  const page = await browser.newPage(app.url);
  await page.waitForSelector(".app-shell", { timeout: 15_000 });

  return {
    app,
    provider,
    browser,
    page,
    home,
    close: async () => {
      await browser.close().catch(() => {});
      await app.shutdown();
      await Deno.remove(home, { recursive: true }).catch(() => {});
    },
  };
}

/** Poll until `predicate` evaluates truthy in the page, or time out. */
export async function waitFor(
  page: Page,
  predicate: string,
  { timeoutMs = 10_000, label = predicate }: { timeoutMs?: number; label?: string } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await page.evaluate(`Boolean(${predicate})`) as boolean;
    if (value) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

/** Text content of the whole thread region. */
export function threadText(page: Page): Promise<string> {
  return page.evaluate(
    `document.querySelector("main")?.innerText ?? ""`,
  ) as Promise<string>;
}

/** Type into the composer and press Enter. */
export async function sendMessage(page: Page, text: string): Promise<void> {
  const composer = await page.waitForSelector("textarea", { timeout: 5000 });
  await composer.click();
  await composer.type(text);
  await page.keyboard.press("Enter");
}

/** Create a session through the sidebar's + button. */
export async function newSession(page: Page): Promise<void> {
  await waitFor(page, `document.querySelector('button[aria-label="New session"]')`, {
    label: "the new-session button",
  });
  await page.evaluate(`document.querySelector('button[aria-label="New session"]')?.click()`);
  await waitFor(page, `document.querySelector("textarea")`, { label: "composer" });
}
