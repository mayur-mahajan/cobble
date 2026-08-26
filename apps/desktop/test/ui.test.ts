/**
 * Popover placement (PLAN.md §12.1).
 *
 * A menu that opens off the bottom of the window, or off the right edge, is the
 * kind of bug that only shows up on someone else's screen size — so the maths
 * is a pure function and it is tested directly.
 */

import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { placeMenu } from "../ui/components/ui.tsx";
import { formatTokens, shortenPath, totalTokens } from "../ui/components/sidebar/StatusFooter.tsx";
import { PROFILE_ICONS, profileIcon } from "../ui/components/icons.ts";
import { hexFlower, insideHex } from "../ui/lib/mark.ts";
import {
  drawMark,
  insideRoundedRect,
  MACOS_BODY,
  MACOS_SIZES,
} from "../../../scripts/make-icons.ts";

const VIEW = { width: 1200, height: 800 };

function anchor(top: number, left: number, width = 200, height = 28) {
  return { top, left, bottom: top + height, right: left + width, width };
}

Deno.test("a menu opens below its anchor when there is room", () => {
  const box = placeMenu(anchor(100, 40), "start", undefined, VIEW);
  assertEquals(box.top, 132);
  assertEquals(box.bottom, undefined);
  assertEquals(box.left, 40);
  assertEquals(box.minWidth, 200);
  assert(box.maxHeight > 600, "should offer most of the window below");
});

Deno.test("a menu near the bottom flips above its anchor", () => {
  const box = placeMenu(anchor(740, 40), "start", undefined, VIEW);
  assertEquals(box.top, undefined);
  assertEquals(box.bottom, 800 - 740 + 4);
  assert(box.maxHeight > 700, "the space above is what it gets");
});

Deno.test("a menu never runs off the right edge", () => {
  const box = placeMenu(anchor(100, 1150, 60), "start", 300, VIEW);
  // Wants to start at 1150 with a 300px menu; that would end at 1450.
  assertEquals(box.minWidth, 300);
  assert(box.left + box.minWidth <= VIEW.width, `right edge at ${box.left + box.minWidth}`);
});

Deno.test("end alignment lines the menu up with the anchor's right edge", () => {
  const box = placeMenu(anchor(100, 400, 40), "end", 150, VIEW);
  // Anchor right edge is 440; a 150-wide menu therefore starts at 290.
  assertEquals(box.left, 290);
});

Deno.test("a menu is never wider than it is told, nor narrower than its anchor", () => {
  assertEquals(placeMenu(anchor(100, 40, 320), "start", 150, VIEW).minWidth, 320);
  assertEquals(placeMenu(anchor(100, 40, 80), "start", 260, VIEW).minWidth, 260);
});

Deno.test("a menu is kept on screen even when the anchor is off the left edge", () => {
  const box = placeMenu(anchor(100, -50), "start", undefined, VIEW);
  assert(box.left >= 0, `left was ${box.left}`);
});

// ── Working-folder display (§12.5) ────────────────────────────────────────────

const HOME = "/Users/me";

Deno.test("a path under home renders with a tilde", () => {
  assertEquals(shortenPath("/Users/me/Cobble", HOME), "~/Cobble");
  assertEquals(shortenPath("/Users/me", HOME), "~");
});

Deno.test("a long path loses its middle, never its tail", () => {
  // The last segments are what identify the folder.
  assertEquals(shortenPath("/Users/me/src/cobble/apps/desktop", HOME), "~/…/apps/desktop");
  assertEquals(shortenPath("/opt/a/b/c/d", ""), "…/c/d");
});

Deno.test("a path outside home is left alone", () => {
  assertEquals(shortenPath("/tmp/work", HOME), "/tmp/work");
});

Deno.test("no known home still renders something sane", () => {
  assertEquals(shortenPath("/tmp/work", ""), "/tmp/work");
});

// ── Profile icons (§10.1, §13.2) ──────────────────────────────────────────────

Deno.test("every icon in the picker resolves to a distinct drawing", () => {
  const drawings = new Set(PROFILE_ICONS.map((entry) => profileIcon(entry.name)));
  assertEquals(drawings.size, PROFILE_ICONS.length);
  assert(PROFILE_ICONS.length >= 12, "the picker should offer a real choice");
});

Deno.test("an unknown icon name falls back instead of rendering nothing", () => {
  // A hand-edited agent.yml, or a set that changed under an old profile.
  assertEquals(profileIcon("no-such-icon"), profileIcon("sparkles"));
  assertEquals(profileIcon(undefined), profileIcon("sparkles"));
  assertEquals(profileIcon(""), profileIcon("sparkles"));
});

// ── The mark (§12.1) ──────────────────────────────────────────────────────────

Deno.test("the flower is seven hexagons, centre first", () => {
  const cells = hexFlower({ size: 64, radius: 9, gap: 1.8 });
  assertEquals(cells.length, 7);
  assertEquals([cells[0]!.cx, cells[0]!.cy], [32, 32]);
  // Six points each.
  for (const cell of cells) assertEquals(cell.points.split(" ").length, 6);
});

Deno.test("exactly two cells are open, and they form the C's mouth", () => {
  const cells = hexFlower({ size: 64, radius: 9, gap: 1.8 });
  const open = cells.filter((cell) => cell.tint === 0);
  assertEquals(open.length, 2);

  // The centre, and the cell to its right — the gap the eye reads as a C.
  const [centre, right] = open;
  assertEquals(centre!.cy, right!.cy);
  assert(right!.cx > centre!.cx, "the open ring cell must be the right-hand one");
});

Deno.test("the tints graduate rather than jumping", () => {
  const tints = hexFlower().filter((cell) => cell.tint > 0).map((cell) => cell.tint);
  assertEquals(tints.length, 5);
  assertEquals(Math.max(...tints), 1);
  // Spread any wider and the C's tips vanish at 32px.
  assert(Math.min(...tints) >= 0.5, `faintest tint was ${Math.min(...tints)}`);
});

Deno.test("the flower fits its canvas with room to breathe", () => {
  const cells = hexFlower({ size: 64, radius: 9, gap: 1.8 });
  const coords = cells.flatMap((cell) =>
    cell.points.split(" ").map((pair) => pair.split(",").map(Number) as [number, number])
  );
  const xs = coords.map(([x]) => x);
  const ys = coords.map(([, y]) => y);

  assert(Math.min(...xs) > 4 && Math.max(...xs) < 60, "horizontal bleed");
  assert(Math.min(...ys) > 4 && Math.max(...ys) < 60, "vertical bleed");
  // Symmetric about both axes, or the mark looks knocked askew.
  assertEquals(Math.round(Math.min(...xs) + Math.max(...xs)), 64);
  assertEquals(Math.round(Math.min(...ys) + Math.max(...ys)), 64);
});

Deno.test("a point inside a hexagon is inside, and its corners are not", () => {
  const r = 9;
  assert(insideHex(32, 32, 32, 32, r), "the centre");
  assert(insideHex(32, 32 - r * 0.98, 32, 32, r), "just inside the top vertex");
  assert(!insideHex(32 + r, 32, 32, 32, r), "past the flat side");
  // The bounding-box corner is outside a hexagon but inside a square.
  assert(!insideHex(32 + r * 0.85, 32 - r * 0.85, 32, 32, r), "the corner gap");
});

// ── Token counts (§12.5) ──────────────────────────────────────────────────────

Deno.test("token counts read as sizes, not as seven-digit numbers", () => {
  assertEquals(formatTokens(0), "0");
  assertEquals(formatTokens(847), "847");
  assertEquals(formatTokens(999), "999");
  assertEquals(formatTokens(1_000), "1.0k");
  assertEquals(formatTokens(12_345), "12.3k");
  assertEquals(formatTokens(999_900), "999.9k");
  assertEquals(formatTokens(1_500_000), "1.5M");
  assertEquals(formatTokens(1_483_920), "1.5M");
  assertEquals(formatTokens(2_100_000_000), "2.1B");
});

Deno.test("a nonsense count formats as zero rather than NaN", () => {
  assertEquals(formatTokens(Number.NaN), "0");
  assertEquals(formatTokens(-5), "0");
});

Deno.test("the total counts every billed class, cached and written included", () => {
  assertEquals(
    totalTokens({
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: 900,
      cacheWriteTokens: 20,
      reasoningTokens: 40, // already inside outputTokens; must not be added
    }),
    1_070,
  );
  assertEquals(totalTokens(undefined), 0);
});

// ── Icon rasteriser (§14.1) ───────────────────────────────────────────────────

Deno.test("a rounded rectangle actually rounds its corners", () => {
  // The original test used strict inequalities that were never true, so the
  // rounding was a no-op and every icon shipped square-cornered.
  const size = 100;
  const radius = 25;
  const inside = (x: number, y: number) => insideRoundedRect(x, y, 0, 0, size, size, radius);

  assert(inside(50, 50), "the middle");
  assert(inside(1, 50), "against the left edge, mid-height");
  assert(inside(50, 1), "against the top edge, mid-width");

  // The four corners of the bounding square fall outside the rounded shape.
  assert(!inside(0, 0), "top-left corner");
  assert(!inside(size, 0), "top-right corner");
  assert(!inside(0, size), "bottom-left corner");
  assert(!inside(size, size), "bottom-right corner");

  // Just inside the corner arc is in; just outside is out.
  const near = radius - radius / Math.SQRT2; // the arc at 45°
  assert(inside(near + 1, near + 1), "inside the corner arc");
  assert(!inside(near - 2, near - 2), "outside the corner arc");
});

Deno.test("a zero radius leaves a plain rectangle", () => {
  assert(insideRoundedRect(0, 0, 0, 0, 10, 10, 0), "corners stay with no radius");
  assert(!insideRoundedRect(11, 5, 0, 0, 10, 10, 0), "still bounded");
});

Deno.test("macOS artwork leaves Apple's margin; every other platform fills its box", () => {
  const size = 128;
  const bounds = (rgba: Uint8Array) => {
    let min = size, max = -1;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (rgba[(y * size + x) * 4 + 3]! > 8) {
          if (x < min) min = x;
          if (x > max) max = x;
        }
      }
    }
    return (max - min + 1) / size;
  };

  // macOS reserves a margin around every app icon — its own put an 824pt body
  // on a 1024pt canvas. Filling the canvas made Cobble ~20% larger than its
  // neighbours in the Dock.
  const mac = bounds(drawMark(size, "macos"));
  assertAlmostEquals(mac, MACOS_BODY, 0.02, `macOS body was ${(mac * 100).toFixed(1)}%`);

  // Windows and Linux expect the opposite: the same margin would make the icon
  // look small beside its neighbours.
  assertAlmostEquals(bounds(drawMark(size, "full-bleed")), 1, 0.01);
});

Deno.test("the macOS set covers every size the platform asks for, @2x included", () => {
  // 16 and 32 have @2x variants at 32 and 64; 128/256/512 at 256/512/1024.
  for (const size of [16, 32, 64, 128, 256, 512, 1024]) {
    assert(MACOS_SIZES.includes(size), `missing ${size}`);
  }
});
