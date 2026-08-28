/**
 * Composer attachments (PLAN.md §12.4).
 *
 * The interesting case is a *dropped* file. It arrives without the media type
 * that `<input type="file">` supplies, so accepting one means falling back to
 * the extension and ultimately to the bytes themselves — which is why the
 * sniffing is a pure function and is tested directly.
 */

import { assert, assertEquals } from "@std/assert";
import {
  droppedUrl,
  isSupportedImage,
  MAX_IMAGE_BYTES,
  readImage,
  shouldChipPaste,
} from "../ui/components/composer/attachments.ts";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const GIF = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
/** RIFF, then a size field, then WEBP. */
const WEBP = [0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50];

function file(name: string, type: string, bytes: number[] = PNG): File {
  return new File([new Uint8Array([...bytes, 0, 1, 2, 3])], name, { type });
}

Deno.test("isSupportedImage takes the media type when the picker supplies one", () => {
  assert(isSupportedImage(file("shot.png", "image/png")));
  assert(isSupportedImage(file("shot.jpg", "image/jpeg")));
  assert(!isSupportedImage(file("notes.txt", "text/plain")));
});

Deno.test("isSupportedImage falls back to the extension for a typeless drop", () => {
  // A drop routinely arrives with `type` empty; before this it was discarded.
  assert(isSupportedImage(file("shot.png", "")));
  assert(isSupportedImage(file("SHOT.JPEG", "")));
  assert(isSupportedImage(file("frame.webp", "")));
  assert(!isSupportedImage(file("bundle.zip", "")));
  assert(!isSupportedImage(file("noextension", "")));
});

Deno.test("readImage accepts a drop with neither type nor extension", async () => {
  const attachment = await readImage(file("clipboard", "", PNG), 1);
  assert(attachment, "the bytes alone should identify it");
  assertEquals(attachment.mediaType, "image/png");
  assertEquals(attachment.label, "[Image 1]");
});

Deno.test("readImage identifies each supported format from its bytes", async () => {
  const cases: Array<[number[], string]> = [
    [PNG, "image/png"],
    [JPEG, "image/jpeg"],
    [GIF, "image/gif"],
    [WEBP, "image/webp"],
  ];
  for (const [bytes, expected] of cases) {
    const attachment = await readImage(file("drop", "", bytes), 1);
    assertEquals(attachment?.mediaType, expected);
  }
});

Deno.test("readImage trusts the bytes over a wrong declared type", async () => {
  const mislabelled = await readImage(file("shot.gif", "image/gif", PNG), 1);
  assertEquals(mislabelled?.mediaType, "image/png");
});

Deno.test("readImage rejects what is not an image", async () => {
  assertEquals(await readImage(file("bundle.zip", "", [0x50, 0x4b, 0x03, 0x04]), 1), undefined);
  assertEquals(await readImage(file("notes.txt", "text/plain", [0x68, 0x69]), 1), undefined);
});

Deno.test("readImage refuses anything past the size ceiling", async () => {
  const huge = new File([new Uint8Array(MAX_IMAGE_BYTES + 1)], "big.png", { type: "image/png" });
  assertEquals(await readImage(huge, 1), undefined);
});

Deno.test("shouldChipPaste splits inline text from chipped text", () => {
  assert(!shouldChipPaste("a short line"));
  assert(shouldChipPaste("x".repeat(2001)));
  assert(shouldChipPaste("line\n".repeat(16)));
});

/** The shape WebKitGTK actually hands over: the path behind a long style run. */
const WEBKIT_HTML = '<a style="caret-color: rgb(0, 0, 0); color: rgb(0, 0, 0); ' +
  "font-style: normal; font-variant-caps: normal; font-weight: 400; letter-spacing: normal; " +
  "orphans: 2; text-align: start; text-indent: 0px; text-transform: none; white-space: normal; " +
  'widows: 2; word-spacing: 0px; -webkit-tap-highlight-color: rgba(0, 0, 0, 0.4);" ' +
  'href="file:///home/someone/Pictures/a%20shot.png">a shot.png</a>';

Deno.test("droppedUrl prefers the uri list when the platform fills it in", () => {
  assertEquals(
    droppedUrl({ uriList: "# a comment\r\nfile:///tmp/one.png\r\n" }),
    "file:///tmp/one.png",
  );
});

Deno.test("droppedUrl digs the path out of WebKit's markup", () => {
  // The observed payload: uri-list advertised but empty, path only in the HTML.
  assertEquals(
    droppedUrl({ uriList: "", html: WEBKIT_HTML }),
    "file:///home/someone/Pictures/a%20shot.png",
  );
});

Deno.test("droppedUrl reads an image dragged out of a page", () => {
  assertEquals(
    droppedUrl({ html: '<img src="https://example.test/cat.png?a=1&amp;b=2" alt="">' }),
    "https://example.test/cat.png?a=1&b=2",
  );
});

Deno.test("droppedUrl takes plain text only for a local path", () => {
  assertEquals(droppedUrl({ plain: "file:///tmp/two.png" }), "file:///tmp/two.png");
  // An ordinary link should drop as text, not be fetched as an image.
  assertEquals(droppedUrl({ plain: "https://example.test/article" }), undefined);
  assertEquals(droppedUrl({}), undefined);
});

Deno.test("droppedUrl reads a path GTK left as the anchor's text", () => {
  // The payload observed on KDE/Wayland: no href, no src, the URL is the text.
  const html = '<a style="caret-color: rgb(0, 0, 0); color: rgb(0, 0, 0); font-weight: 400; ' +
    '-webkit-tap-highlight-color: rgba(0, 0, 0, 0.4);">file:///home/someone/Desktop/Untitled.jpg</a>';
  assertEquals(droppedUrl({ uriList: "", html }), "file:///home/someone/Desktop/Untitled.jpg");
});

Deno.test("droppedUrl is not fooled by a url() inside a style attribute", () => {
  const html = '<a style="background: url(file:///wrong/decoration.png);" ' +
    'href="file:///right/shot.png">shot</a>';
  assertEquals(droppedUrl({ html }), "file:///right/shot.png");
});
