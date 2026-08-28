/**
 * Attachment handling (PLAN.md §12.4).
 *
 * Images and large pastes never go inline into the textarea. They become chips
 * with a label, and on send the label stays in the prose while the real bytes
 * ride alongside — so the model sees `[Image 1]` in context *and* the image.
 */

import type { Attachment, ContentPart } from "../../lib/types.ts";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGES = 10;
/** A paste larger than either threshold becomes a chip rather than inline text. */
export const PASTE_CHAR_THRESHOLD = 2000;
export const PASTE_LINE_THRESHOLD = 15;

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/**
 * Extension fallback. A file picked through `<input type="file">` arrives with
 * the platform's media type set, but a *dropped* file frequently does not —
 * the drag payload carries a path, and `type` comes back empty. Without this
 * the drop was filtered out with no chip and no error.
 */
const IMAGE_EXTENSIONS: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/** What the file *claims* to be, by media type then by extension. */
function declaredImageType(file: File): string | undefined {
  if (IMAGE_TYPES.has(file.type)) return file.type;
  const extension = file.name.toLowerCase().split(".").pop();
  return extension ? IMAGE_EXTENSIONS[extension] : undefined;
}

/**
 * What the file actually *is*. The bytes outrank both the declared type and the
 * extension, either of which can be absent or simply wrong.
 */
function sniffImageType(bytes: Uint8Array): string | undefined {
  const starts = (...signature: number[]) =>
    signature.every((byte, index) => bytes[index] === byte);

  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  // RIFF....WEBP — the size field sits between the two markers.
  if (
    starts(0x52, 0x49, 0x46, 0x46) && [0x57, 0x45, 0x42, 0x50].every(
      (byte, index) => bytes[8 + index] === byte,
    )
  ) return "image/webp";

  return undefined;
}

export interface ImageAttachment {
  kind: "image";
  id: string;
  label: string;
  mediaType: string;
  /** base64, no data: prefix. */
  data: string;
  bytes: number;
  previewUrl: string;
}

export interface PasteAttachment {
  kind: "pasted-text";
  id: string;
  label: string;
  text: string;
  lines: number;
}

export type ComposerAttachment = ImageAttachment | PasteAttachment;

/** Cheap synchronous test, for deciding whether to intercept an event. */
export function isSupportedImage(file: File): boolean {
  return declaredImageType(file) !== undefined;
}

/**
 * The URL behind a drop that produced no `File` objects.
 *
 * WebKitGTK reports `text/uri-list` among the drag's types but hands the page
 * an empty string for it — the path is only reachable through the `text/html`
 * flavour, where it sits in an `<img src>` or `<a href>` behind a long inline
 * style attribute. Plain text is honoured only for `file:` URLs, so that
 * dropping an ordinary link still drops text rather than trying to attach it.
 */
export function droppedUrl(
  payload: { uriList?: string; html?: string; plain?: string },
): string | undefined {
  const listed = (payload.uriList ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("#"));
  if (listed) return listed;

  // Style attributes are stripped first: they are long, and a `url(...)` inside
  // one would otherwise be mistaken for the dragged file.
  const markup = (payload.html ?? "").replace(/\sstyle\s*=\s*"[^"]*"/gi, "");
  const attribute = markup.match(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/i) ??
    markup.match(/<a\b[^>]*?\bhref\s*=\s*["']([^"']+)["']/i);
  if (attribute?.[1]) return attribute[1].replaceAll("&amp;", "&");

  // GTK writes the path as the anchor's *text*, with no href at all:
  // `<a style="…">file:///home/someone/shot.jpg</a>`.
  const bare = markup.match(/(?:file|https?):\/\/[^\s"'<>]+/i);
  if (bare) return bare[0].replaceAll("&amp;", "&");

  const plain = (payload.plain ?? "").trim();
  return plain.toLowerCase().startsWith("file://") ? plain : undefined;
}

export function shouldChipPaste(text: string): boolean {
  return text.length > PASTE_CHAR_THRESHOLD ||
    text.split("\n").length > PASTE_LINE_THRESHOLD;
}

let seq = 0;
const nextId = () => `a${++seq}`;

export async function readImage(file: File, index: number): Promise<ImageAttachment | undefined> {
  if (file.size > MAX_IMAGE_BYTES) return undefined;

  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);

  // Decided here rather than by the caller: only once the bytes are in hand can
  // a typeless drop be told apart from a file that is genuinely not an image.
  const mediaType = sniffImageType(bytes) ?? declaredImageType(file);
  if (!mediaType) return undefined;

  let binary = "";
  // Chunked, because a 10 MB spread would blow the argument limit.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }

  return {
    kind: "image",
    id: nextId(),
    label: `[Image ${index}]`,
    mediaType,
    data: btoa(binary),
    bytes: file.size,
    previewUrl: URL.createObjectURL(file),
  };
}

export function makePaste(text: string, index: number): PasteAttachment {
  const lines = text.split("\n").length;
  return {
    kind: "pasted-text",
    id: nextId(),
    label: `[Pasted text #${index} +${lines} lines]`,
    text,
    lines,
  };
}

/**
 * Assemble the wire parts (§12.4): the typed prose first — including the chip
 * labels — then each image, then each paste's full content under its label.
 */
export function buildParts(
  text: string,
  attachments: ComposerAttachment[],
): { parts: ContentPart[]; metadata: Attachment[] } {
  const images = attachments.filter((a): a is ImageAttachment => a.kind === "image");
  const pastes = attachments.filter((a): a is PasteAttachment => a.kind === "pasted-text");

  // Labels the person did not weave into their sentence still need to appear.
  const missing = attachments.filter((a) => !text.includes(a.label)).map((a) => a.label);
  const prose = [text.trim(), missing.join(" ")].filter(Boolean).join("\n");

  const parts: ContentPart[] = [];
  if (prose) parts.push({ type: "text", text: prose });

  for (const image of images) {
    parts.push({ type: "image", mediaType: image.mediaType, data: image.data });
  }
  for (const paste of pastes) {
    parts.push({ type: "text", text: `${paste.label}\n${paste.text}` });
  }

  const metadata: Attachment[] = [
    ...images.map((image) => ({
      kind: "image" as const,
      label: image.label,
      mediaType: image.mediaType,
      bytes: image.bytes,
    })),
    ...pastes.map((paste) => ({
      kind: "pasted-text" as const,
      label: paste.label,
      lines: paste.lines,
    })),
  ];

  return { parts, metadata };
}
