/**
 * Dropped-attachment fetching (PLAN.md §12.4).
 *
 * The page cannot read a `file://` URL from an http origin, so the server does
 * it. That makes this the one place where markup handed over by a drag turns
 * into a filesystem read, and the guards around it are worth pinning down.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  AttachmentUnavailable,
  fetchDropped,
  MAX_ATTACHMENT_BYTES,
} from "../src/server/attachments.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "cobble-drop-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("fetchDropped reads a local file the page could not touch", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "a shot.png");
    await Deno.writeFile(path, PNG);

    const attachment = await fetchDropped(`file://${encodeURI(path)}`);
    assertEquals(attachment.name, "a shot.png", "the percent-encoded name is decoded");
    assertEquals(attachment.bytes, PNG);
  });
});

Deno.test("fetchDropped refuses a directory", async () => {
  await withTempDir(async (dir) => {
    await assertRejects(
      () => fetchDropped(`file://${encodeURI(dir)}`),
      AttachmentUnavailable,
      "not a file",
    );
  });
});

Deno.test("fetchDropped refuses a file past the ceiling", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "huge.png");
    await Deno.writeFile(path, new Uint8Array(MAX_ATTACHMENT_BYTES + 1));
    await assertRejects(
      () => fetchDropped(`file://${encodeURI(path)}`),
      AttachmentUnavailable,
      "too large",
    );
  });
});

Deno.test("fetchDropped refuses a path that is not there", async () => {
  await assertRejects(
    () => fetchDropped("file:///definitely/not/here.png"),
    AttachmentUnavailable,
  );
});

Deno.test("fetchDropped allows only file, http and https", async () => {
  for (const url of ["data:image/png;base64,AAAA", "ftp://host/x.png", "javascript:alert(1)"]) {
    const error = await assertRejects(() => fetchDropped(url), AttachmentUnavailable);
    assert(error.message.includes("scheme"), `expected a scheme complaint, got: ${error.message}`);
  }
});

Deno.test("fetchDropped rejects what is not a URL at all", async () => {
  await assertRejects(() => fetchDropped("/home/someone/shot.png"), AttachmentUnavailable);
});
