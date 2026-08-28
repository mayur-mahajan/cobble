/**
 * Dropped-attachment fetching (PLAN.md §12.4).
 *
 * A file dragged onto the window does not arrive as a `File`. WebKitGTK hands
 * the page a `text/uri-list` — and, on this platform, withholds even that,
 * leaving only the `text/html` flavour with the path in its markup. Either way
 * the page ends up holding a URL it cannot read: `file://` is not fetchable
 * from an http origin, and a remote image is subject to CORS.
 *
 * The server has neither restriction, so the UI sends the URL here and gets
 * bytes back. Deciding whether those bytes are an acceptable image stays in the
 * UI, next to the size and format rules the attachment button already applies.
 */

import { fromFileUrl } from "@std/path";

/** Matches the composer's own ceiling; a stream past it is abandoned. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export class AttachmentUnavailable extends Error {}

const ALLOWED = new Set(["file:", "http:", "https:"]);

export interface FetchedAttachment {
  name: string;
  mediaType: string;
  bytes: Uint8Array;
}

/** The file name a URL implies, for the chip label and the extension fallback. */
function nameFrom(url: URL): string {
  const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
  return decodeURIComponent(last) || "dropped";
}

export async function fetchDropped(raw: string): Promise<FetchedAttachment> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AttachmentUnavailable(`not a URL: ${raw.slice(0, 120)}`);
  }

  if (!ALLOWED.has(url.protocol)) {
    throw new AttachmentUnavailable(`unsupported scheme: ${url.protocol}`);
  }

  if (url.protocol === "file:") {
    const path = fromFileUrl(url);
    const stat = await Deno.stat(path).catch(() => {
      throw new AttachmentUnavailable(`cannot read ${path}`);
    });
    if (!stat.isFile) throw new AttachmentUnavailable(`not a file: ${path}`);
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      throw new AttachmentUnavailable(`too large: ${stat.size} bytes`);
    }
    return {
      name: nameFrom(url),
      mediaType: "application/octet-stream",
      bytes: await Deno.readFile(path),
    };
  }

  const response = await fetch(url).catch(() => {
    throw new AttachmentUnavailable(`could not fetch ${url.host}`);
  });
  if (!response.ok) {
    throw new AttachmentUnavailable(`${url.host} answered ${response.status}`);
  }

  // Trust the header only as a hint; the body is still capped below.
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_ATTACHMENT_BYTES) {
    await response.body?.cancel();
    throw new AttachmentUnavailable(`too large: ${declared} bytes`);
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new AttachmentUnavailable(`too large: ${bytes.byteLength} bytes`);
  }

  return {
    name: nameFrom(url),
    mediaType: response.headers.get("content-type")?.split(";")[0]?.trim() ||
      "application/octet-stream",
    bytes,
  };
}
