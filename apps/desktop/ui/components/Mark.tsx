/**
 * The Cobble mark.
 *
 * Drawn inline rather than loaded as an asset so it takes the accent token and
 * therefore the theme. Geometry comes from `lib/mark.ts`, which the app icons
 * are generated from too — the two cannot drift.
 */

import { hexFlower } from "../lib/mark.ts";

const CELLS = hexFlower({ size: 64, radius: 9, gap: 1.8 });

export function Mark({ size = 20, muted = false }: { size?: number; muted?: boolean }) {
  const color = muted ? "var(--text-3)" : "var(--accent)";

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden
      style={{ flex: "none", display: "block" }}
    >
      {CELLS.map((cell, index) =>
        cell.tint > 0
          ? <polygon key={index} points={cell.points} fill={color} opacity={cell.tint} />
          : (
            <polygon
              key={index}
              points={cell.points}
              fill="none"
              stroke={color}
              strokeOpacity={0.45}
              // Scaled for the 64-unit viewBox: reads as a hairline at 18px.
              strokeWidth={2}
              strokeLinejoin="round"
            />
          )
      )}
    </svg>
  );
}
