#!/usr/bin/env -S deno run -A
/**
 * Generate the app icons (PLAN.md §14.1).
 *
 * The mark is drawn from `apps/desktop/ui/lib/mark.ts` — the same geometry the
 * app renders and `icon.svg` is generated from — so the repo needs no binary
 * assets and the three can never disagree.
 *
 * **Two artworks, not one.** macOS reserves a margin around every app icon: its
 * own icons put an 824pt body on a 1024pt canvas, so a full-bleed icon sits
 * about 20% larger than its neighbours in the Dock. Windows and Linux expect
 * the opposite — an icon that fills its box — so padding there would make
 * Cobble look small. Each platform gets the artwork it expects.
 *
 * The macOS `.icns` is assembled by `deno desktop` from the plain PNGs named in
 * `apps/desktop/deno.json`, which is the documented path; Windows needs a real
 * `.ico`, which is built here.
 *
 * Run: `deno run -A scripts/make-icons.ts`
 */

import { dirname, fromFileUrl, join } from "@std/path";
import { hexFlower, insideHex } from "../apps/desktop/ui/lib/mark.ts";

const ROOT = dirname(dirname(fromFileUrl(import.meta.url)));
const ICONS = join(ROOT, "apps", "desktop", "icons");

/** Sizes macOS asks for, including the @2x variants of each. */
const MACOS_SIZES = [16, 32, 64, 128, 256, 512, 1024];
/** Sizes a Windows .ico carries. */
const ICO_SIZES = [16, 32, 48, 64, 128, 256];

/**
 * Apple's icon grid: an 824pt body centred on a 1024pt canvas, corner radius
 * 185.4pt. Expressed as proportions so every size derives from the same shape.
 */
const MACOS_BODY = 824 / 1024;
const MACOS_RADIUS = 185.4 / 824;

/** Windows and Linux fill their canvas; the radius is of the full square. */
const FULL_BLEED_RADIUS = 0.2237;

const BRAND = { r: 0x5e, g: 0x6a, b: 0xd2 };

/** Minimal PNG encoder — one dependency-free path for the placeholder. */
async function encodePng(
  width: number,
  height: number,
  rgba: Uint8Array,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  const crc32 = (bytes: Uint8Array): number => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const typeBytes = new TextEncoder().encode(type);
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(typeBytes, 4);
    out.set(data, 8);
    const forCrc = new Uint8Array(4 + data.length);
    forCrc.set(typeBytes, 0);
    forCrc.set(data, 4);
    view.setUint32(8 + data.length, crc32(forCrc));
    return out;
  };

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  chunks.push(chunk("IHDR", ihdr));

  // One filter byte (0 = none) per scanline, then deflate the lot.
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 4)] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (1 + width * 4) + 1);
  }

  const compressed = await deflate(raw);
  chunks.push(chunk("IDAT", compressed));
  chunks.push(chunk("IEND", new Uint8Array(0)));

  const total = signature.length + chunks.reduce((sum, c) => sum + c.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  png.set(signature, offset);
  offset += signature.length;
  for (const c of chunks) {
    png.set(c, offset);
    offset += c.length;
  }
  return png;
}

/** zlib stream via the platform's own compressor. */
async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream()
    .pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A rounded square in the brand colour with a lighter notch — a placeholder. */
/** Proportion of the canvas left clear around the flower, as in icon.svg. */
const INSET = 0.16;
/** Outline stroke width in mark units (a 64-unit canvas), as in icon.svg. */
const STROKE = 2.2;
/** Samples per axis. The mark is all diagonals; unsampled edges look chewed. */
const SUPERSAMPLE = 3;

/**
 * Rasterise the mark: white hexagons at graduating tints on the brand ground.
 *
 * White on accent rather than accent on white, because an icon is seen at 16px
 * against a dock or menu bar of unknown colour, and a solid ground is what keeps
 * it legible there.
 */
function drawMark(size: number, platform: "macos" | "full-bleed" = "full-bleed"): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);

  // The body is the rounded square. On macOS it is inset inside the canvas; on
  // Windows and Linux it *is* the canvas.
  const body = platform === "macos" ? size * MACOS_BODY : size;
  const bodyLeft = (size - body) / 2;
  const radius = body * (platform === "macos" ? MACOS_RADIUS : FULL_BLEED_RADIUS);

  // The flower keeps the same proportion of the body whichever platform it is.
  const scale = (body * (1 - INSET * 2)) / 64;
  const offset = bodyLeft + body * INSET;

  // Cell geometry once, in canvas pixels.
  const cells = hexFlower({ size: 64, radius: 9, gap: 1.8 }).map((cell) => {
    const r = 9 * scale;
    const apothem = (Math.sqrt(3) / 2) * r;
    const half = (STROKE * scale) / 2;
    return {
      cx: cell.cx * scale + offset,
      cy: cell.cy * scale + offset,
      tint: cell.tint,
      r,
      // Scaling a regular hexagon about its centre scales its apothem too, so
      // the stroke band is exactly these two radii.
      outer: r * ((apothem + half) / apothem),
      inner: r * ((apothem - half) / apothem),
    };
  });

  const step = 1 / SUPERSAMPLE;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let ground = 0;
      let white = 0;

      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        for (let sx = 0; sx < SUPERSAMPLE; sx++) {
          const px = x + (sx + 0.5) * step;
          const py = y + (sy + 0.5) * step;
          if (!insideRoundedRect(px, py, bodyLeft, bodyLeft, body, body, radius)) continue;
          ground++;

          for (const cell of cells) {
            if (cell.tint > 0) {
              if (insideHex(px, py, cell.cx, cell.cy, cell.r)) {
                white += cell.tint;
                break;
              }
            } else if (
              insideHex(px, py, cell.cx, cell.cy, cell.outer) &&
              !insideHex(px, py, cell.cx, cell.cy, cell.inner)
            ) {
              white += 0.72;
              break;
            }
          }
        }
      }

      const samples = SUPERSAMPLE * SUPERSAMPLE;
      if (ground === 0) continue;

      const coverage = ground / samples;
      const mix = white / samples; // already weighted by tint
      const i = (y * size + x) * 4;
      rgba[i] = Math.round(BRAND.r + (255 - BRAND.r) * mix);
      rgba[i + 1] = Math.round(BRAND.g + (255 - BRAND.g) * mix);
      rgba[i + 2] = Math.round(BRAND.b + (255 - BRAND.b) * mix);
      rgba[i + 3] = Math.round(255 * coverage);
    }
  }
  return rgba;
}

function insideRoundedRect(
  x: number,
  y: number,
  left: number,
  top: number,
  width: number,
  height: number,
  radius: number,
): boolean {
  const right = left + width;
  const bottom = top + height;
  if (x < left || x > right || y < top || y > bottom) return false;

  // Clamp to the rectangle the corner circles are centred on: inside the
  // straight edges the clamped point *is* the point, so the distance is zero.
  const nearestX = Math.min(Math.max(x, left + radius), right - radius);
  const nearestY = Math.min(Math.max(y, top + radius), bottom - radius);
  const dx = x - nearestX;
  const dy = y - nearestY;
  return dx * dx + dy * dy <= radius * radius;
}

function buildIco(pngs: Map<number, Uint8Array>): Uint8Array {
  const sizes = [16, 32, 48, 64, 128, 256].filter((size) => pngs.has(size));
  const header = new Uint8Array(6 + sizes.length * 16);
  const view = new DataView(header.buffer);
  view.setUint16(0, 0, true);
  view.setUint16(2, 1, true); // ICO
  view.setUint16(4, sizes.length, true);

  let offset = header.length;
  const bodies: Uint8Array[] = [];
  sizes.forEach((size, index) => {
    const png = pngs.get(size)!;
    const entry = 6 + index * 16;
    header[entry] = size >= 256 ? 0 : size;
    header[entry + 1] = size >= 256 ? 0 : size;
    header[entry + 2] = 0; // palette
    header[entry + 3] = 0;
    view.setUint16(entry + 4, 1, true); // planes
    view.setUint16(entry + 6, 32, true); // bpp
    view.setUint32(entry + 8, png.length, true);
    view.setUint32(entry + 12, offset, true);
    offset += png.length;
    bodies.push(png);
  });

  const total = header.length + bodies.reduce((sum, body) => sum + body.length, 0);
  const out = new Uint8Array(total);
  out.set(header, 0);
  let cursor = header.length;
  for (const body of bodies) {
    out.set(body, cursor);
    cursor += body.length;
  }
  return out;
}

if (import.meta.main) {
  await Deno.mkdir(ICONS, { recursive: true });
  const macDir = join(ICONS, "macos");
  await Deno.mkdir(macDir, { recursive: true });

  // macOS: plain PNGs, which `deno desktop` assembles into the .icns itself —
  // the documented path, and it produces the modern @2x types a hand-rolled
  // container tends to miss.
  for (const size of MACOS_SIZES) {
    await Deno.writeFile(
      join(macDir, `${size}.png`),
      await encodePng(size, size, drawMark(size, "macos")),
    );
  }

  // Windows and Linux: full-bleed. Deno takes a real .ico for Windows.
  const fullBleed = new Map<number, Uint8Array>();
  for (const size of ICO_SIZES) {
    fullBleed.set(size, await encodePng(size, size, drawMark(size, "full-bleed")));
  }
  await Deno.writeFile(join(ICONS, "icon.ico"), buildIco(fullBleed));

  // The Linux icon, and the tray image.
  await Deno.writeFile(
    join(ICONS, "icon.png"),
    await encodePng(512, 512, drawMark(512, "full-bleed")),
  );

  console.log(
    `Wrote ${MACOS_SIZES.length} macOS PNGs, icon.ico, and icon.png to ${ICONS}`,
  );
}

export { buildIco, drawMark, encodePng, insideRoundedRect, MACOS_BODY, MACOS_SIZES };
