#!/usr/bin/env -S deno run -A
/** UI bundle budget (PLAN.md §15.3): ≤ 1.5 MB gzipped. */

const BUDGET_BYTES = 1.5 * 1024 * 1024;
const bundle = new URL("../apps/desktop/static/app.js", import.meta.url);

const raw = await Deno.readFile(bundle);
const gzipped = await new Response(
  new Blob([raw as BlobPart]).stream().pipeThrough(new CompressionStream("gzip")),
).arrayBuffer();

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
console.log(`app.js ${kb(raw.byteLength)} raw · ${kb(gzipped.byteLength)} gzipped`);

if (gzipped.byteLength > BUDGET_BYTES) {
  console.error(`over budget: ${kb(gzipped.byteLength)} > ${kb(BUDGET_BYTES)}`);
  Deno.exit(1);
}
