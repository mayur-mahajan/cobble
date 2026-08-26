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

export function isSupportedImage(file: File): boolean {
  return IMAGE_TYPES.has(file.type);
}

export function shouldChipPaste(text: string): boolean {
  return text.length > PASTE_CHAR_THRESHOLD ||
    text.split("\n").length > PASTE_LINE_THRESHOLD;
}

let seq = 0;
const nextId = () => `a${++seq}`;

export async function readImage(file: File, index: number): Promise<ImageAttachment | undefined> {
  if (!isSupportedImage(file) || file.size > MAX_IMAGE_BYTES) return undefined;

  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  // Chunked, because a 10 MB spread would blow the argument limit.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }

  return {
    kind: "image",
    id: nextId(),
    label: `[Image ${index}]`,
    mediaType: file.type,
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
