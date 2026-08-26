/**
 * The Cobble mark: a hexagon ringed by six more.
 *
 * Five of the ring are filled in graduating tints and read as a **C** opening to
 * the right; the centre and the right-hand cell are outlines only, which is what
 * makes the letter legible rather than a solid flower.
 *
 * Pure geometry, no React and no colour — the in-app mark and the generated app
 * icons both build from this, so the two can never drift apart.
 */

export interface HexCell {
  cx: number;
  cy: number;
  /** `x,y x,y …` for an SVG polygon. */
  points: string;
  /**
   * Fill strength, 0–1. `0` means outline only — the two cells that open the C.
   */
  tint: number;
}

export interface FlowerOptions {
  /** Square canvas edge; the flower is centred in it. */
  size?: number;
  /** Circumradius of one hexagon (centre to point). */
  radius?: number;
  /** Space between neighbouring hexagons. */
  gap?: number;
}

/**
 * Tint per ring position, keyed by the direction of its centre in degrees.
 *
 * `0°` is the right-hand cell: left open, so the eye closes the shape into a C.
 * The rest darken toward the left, which gives the letter a stroke weight. The
 * range is deliberately narrow — spread any wider and the C's tips disappear at
 * 32px, leaving a blob.
 */
const RING_TINT: Record<number, number> = {
  0: 0, // right — open
  60: 0.62, // upper right, the C's top tip
  120: 0.8,
  180: 1, // left, the spine
  240: 0.88,
  300: 0.68, // lower right, the C's bottom tip
};

const RAD = Math.PI / 180;

/** The seven cells, centre first. */
export function hexFlower(options: FlowerOptions = {}): HexCell[] {
  const size = options.size ?? 64;
  const radius = options.radius ?? 9;
  const gap = options.gap ?? 1.8;

  const centre = size / 2;
  // Flat-to-flat width is √3·r, so that plus the gap is the centre spacing.
  const spacing = Math.sqrt(3) * radius + gap;

  const cells: HexCell[] = [
    { cx: centre, cy: centre, points: hexPoints(centre, centre, radius), tint: 0 },
  ];

  for (const [degrees, tint] of Object.entries(RING_TINT)) {
    const angle = Number(degrees) * RAD;
    const cx = centre + spacing * Math.cos(angle);
    // SVG's y grows downward; negate so 60° reads as up-and-right.
    const cy = centre - spacing * Math.sin(angle);
    cells.push({ cx, cy, points: hexPoints(cx, cy, radius), tint });
  }
  return cells;
}

/** A pointy-top hexagon: a vertex straight up, flats to the left and right. */
export function hexPoints(cx: number, cy: number, radius: number): string {
  const points: string[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (90 + i * 60) * RAD;
    points.push(
      `${round(cx + radius * Math.cos(angle))},${round(cy - radius * Math.sin(angle))}`,
    );
  }
  return points.join(" ");
}

/** True when the point is inside the hexagon — the icon rasteriser's test. */
export function insideHex(
  x: number,
  y: number,
  cx: number,
  cy: number,
  radius: number,
): boolean {
  const dx = Math.abs(x - cx);
  const dy = Math.abs(y - cy);
  const halfWidth = (Math.sqrt(3) / 2) * radius;
  if (dx > halfWidth) return false;

  // The slanted edge runs from the top vertex (0, r) to the upper-right one
  // (halfWidth, r/2), so the height available falls off linearly with dx.
  return dy <= radius - (dx / halfWidth) * (radius / 2);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
