#!/usr/bin/env -S deno run -A
/**
 * Build the auto-update manifest from the release artifacts (PLAN.md §14.5).
 *
 * `Deno.autoUpdate()` fetches this and compares versions; a newer entry for the
 * running platform is downloaded and applied on the next restart.
 *
 * Run: `deno run -A scripts/make-manifest.ts <artifacts-dir> <out.json>`
 */

import { basename, dirname, fromFileUrl, join } from "@std/path";
import { walk } from "@std/fs/walk";
import { encodeHex } from "@std/encoding/hex";

const ROOT = dirname(dirname(fromFileUrl(import.meta.url)));

export interface ManifestEntry {
  platform: string;
  arch: string;
  file: string;
  url: string;
  size: number;
  /** SHA-256, so a truncated download is caught before it is applied. */
  sha256: string;
}

export interface UpdateManifest {
  version: string;
  /** ISO date the release was built. */
  published: string;
  notes?: string;
  artifacts: ManifestEntry[];
}

const PLATFORMS: Array<[RegExp, { platform: string; arch: string }]> = [
  [/macos-arm64/, { platform: "darwin", arch: "aarch64" }],
  [/macos-x64/, { platform: "darwin", arch: "x86_64" }],
  [/windows-x64/, { platform: "windows", arch: "x86_64" }],
  [/linux-x64/, { platform: "linux", arch: "x86_64" }],
];

async function sha256(path: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await Deno.readFile(path));
  return encodeHex(new Uint8Array(digest));
}

async function readVersion(): Promise<string> {
  const config = JSON.parse(await Deno.readTextFile(join(ROOT, "deno.json")));
  return String(config.version ?? "0.0.0");
}

export async function buildManifest(
  artifactsDir: string,
  baseUrl: string,
): Promise<UpdateManifest> {
  const artifacts: ManifestEntry[] = [];

  // Installers *and* the extensionless headless binaries, which carry the
  // platform in their filename.
  const INSTALLER = /\.(dmg|msi|AppImage|deb|zip|exe)$/i;
  const HEADLESS = /(^|[/\\])cobble-[a-z0-9-]+(\.exe)?$/i;

  for await (const entry of walk(artifactsDir, { includeDirs: false })) {
    if (!INSTALLER.test(entry.path) && !HEADLESS.test(entry.path)) continue;
    const match = PLATFORMS.find(([pattern]) => pattern.test(entry.path));
    if (!match) continue;
    const [, target] = match;
    const stat = await Deno.stat(entry.path);
    artifacts.push({
      ...target,
      file: basename(entry.path),
      url: `${baseUrl}/${basename(entry.path)}`,
      size: stat.size,
      sha256: await sha256(entry.path),
    });
  }

  artifacts.sort((a, b) => a.file.localeCompare(b.file));

  return {
    version: await readVersion(),
    published: new Date().toISOString(),
    artifacts,
  };
}

if (import.meta.main) {
  const [artifactsDir, outPath] = Deno.args;
  if (!artifactsDir || !outPath) {
    console.error("usage: make-manifest.ts <artifacts-dir> <out.json>");
    Deno.exit(1);
  }

  const version = await readVersion();
  const baseUrl = Deno.env.get("COBBLE_RELEASE_URL") ??
    `https://github.com/cobble-app/cobble/releases/download/v${version}`;

  const manifest = await buildManifest(artifactsDir, baseUrl);
  await Deno.mkdir(dirname(outPath), { recursive: true });
  await Deno.writeTextFile(outPath, `${JSON.stringify(manifest, null, 2)}\n`);

  console.log(
    `Wrote ${outPath} · version ${manifest.version} · ${manifest.artifacts.length} artifacts`,
  );
  if (manifest.artifacts.length === 0) {
    console.error("No artifacts matched a known platform — check the build outputs.");
    Deno.exit(1);
  }
}
