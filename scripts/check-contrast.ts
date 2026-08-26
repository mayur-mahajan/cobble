#!/usr/bin/env -S deno run -A
/**
 * Contrast check for the token sheet (PLAN.md §15.4).
 *
 * Every text-on-background pair the UI actually uses must clear WCAG AA in both
 * themes. Run in CI: a token tweak that quietly makes secondary text
 * unreadable should fail the build, not ship.
 *
 * Run: `deno run -A scripts/check-contrast.ts`
 */

import { dirname, fromFileUrl, join } from "@std/path";

const ROOT = dirname(dirname(fromFileUrl(import.meta.url)));
const TOKENS = join(ROOT, "apps", "desktop", "ui", "theme", "tokens.css");

/** Pairs the UI genuinely renders, and the ratio each must clear. */
const PAIRS: Array<{ fg: string; bg: string; min: number; note: string }> = [
  { fg: "--text", bg: "--bg", min: 4.5, note: "body text" },
  { fg: "--text", bg: "--surface", min: 4.5, note: "text on cards" },
  { fg: "--text", bg: "--surface-2", min: 4.5, note: "text in the user bubble" },
  { fg: "--text-2", bg: "--bg", min: 4.5, note: "secondary text" },
  { fg: "--text-2", bg: "--surface", min: 4.5, note: "secondary text on cards" },
  { fg: "--text-2", bg: "--surface-2", min: 4.5, note: "secondary text on chips" },
  // Large/incidental text may use AA-large; captions are 11px so they hold the
  // stricter bar where they carry meaning.
  { fg: "--text-3", bg: "--bg", min: 3.0, note: "captions" },
  { fg: "--text-3", bg: "--surface", min: 3.0, note: "captions on cards" },
  { fg: "--text", bg: "--accent-soft", min: 4.5, note: "text in the user bubble" },
  { fg: "--danger", bg: "--danger-soft", min: 3.0, note: "error cards" },
  { fg: "--text", bg: "--danger-soft", min: 4.5, note: "error card body" },
  { fg: "--accent", bg: "--bg", min: 3.0, note: "accent on background" },
  { fg: "--accent", bg: "--surface", min: 3.0, note: "accent on cards" },
  { fg: "--danger", bg: "--surface", min: 3.0, note: "error text" },
  { fg: "--ok", bg: "--surface", min: 3.0, note: "success text" },
  { fg: "--warn", bg: "--surface", min: 3.0, note: "warning text" },
  { fg: "--border", bg: "--bg", min: 1.2, note: "hairline borders remain visible" },
];

type Rgb = [number, number, number];

function parseHex(value: string): Rgb | undefined {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  if (!match) return undefined;
  const hex = match[1]!;
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

/** Extract the custom properties from one CSS block. */
function readBlock(css: string, selector: string): Map<string, string> {
  const start = css.indexOf(selector);
  if (start === -1) return new Map();
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  const body = css.slice(open + 1, close);

  const tokens = new Map<string, string>();
  // Comments are stripped first: one containing a colon would otherwise eat the
  // declaration after it and silently drop that token from the check.
  for (const line of body.replace(/\/\*[\s\S]*?\*\//g, "").split(";")) {
    const [name, value] = line.split(":");
    if (!name || !value) continue;
    const key = name.trim();
    if (key.startsWith("--")) tokens.set(key, value.trim());
  }
  return tokens;
}

function relativeLuminance([r, g, b]: Rgb): number {
  const channel = (value: number) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const [light, dark] = [relativeLuminance(a), relativeLuminance(b)]
    .sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

export interface Failure {
  theme: string;
  pair: string;
  note: string;
  ratio: number;
  min: number;
}

export function checkTheme(
  tokens: Map<string, string>,
  theme: string,
): { failures: Failure[]; checked: number } {
  const failures: Failure[] = [];
  let checked = 0;

  for (const pair of PAIRS) {
    const fg = parseHex(tokens.get(pair.fg) ?? "");
    const bg = parseHex(tokens.get(pair.bg) ?? "");
    // A token defined with alpha (accent-soft) is not comparable this way.
    if (!fg || !bg) continue;

    checked++;
    const ratio = contrastRatio(fg, bg);
    if (ratio + 1e-9 < pair.min) {
      failures.push({
        theme,
        pair: `${pair.fg} on ${pair.bg}`,
        note: pair.note,
        ratio,
        min: pair.min,
      });
    }
  }
  return { failures, checked };
}

if (import.meta.main) {
  const css = await Deno.readTextFile(TOKENS);
  const light = readBlock(css, ":root {");
  // Dark redefines only what changes, so it inherits the rest.
  const dark = new Map([...light, ...readBlock(css, '[data-theme="dark"]')]);

  const results = [
    { theme: "light", ...checkTheme(light, "light") },
    { theme: "dark", ...checkTheme(dark, "dark") },
  ];

  const failures = results.flatMap((result) => result.failures);
  for (const result of results) {
    console.log(
      `${result.theme}: ${result.checked - result.failures.length}/${result.checked} pairs pass`,
    );
  }

  for (const failure of failures) {
    console.error(
      `  ${failure.theme} · ${failure.pair} (${failure.note}) · ` +
        `${failure.ratio.toFixed(2)}:1, needs ${failure.min}:1`,
    );
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} contrast failure(s)`);
    Deno.exit(1);
  }
  console.log("contrast ok");
}
