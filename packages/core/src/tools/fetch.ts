/**
 * `fetch` (PLAN.md §7.4).
 *
 * Text and JSON come back truncated to 100 KB; HTML is converted to a
 * markdown-ish text form that keeps link targets, because a wall of tags is
 * worse than useless in a model's context.
 */

import { z } from "zod";
import { defineTool, errorResult, type ToolResult } from "@cobble/loop";
import { MAX_FETCH_BYTES, truncateHead } from "./shared.ts";

/** Strip tags, keep structure and link targets. Deliberately small. */
export function htmlToText(html: string): string {
  let out = html;

  out = out.replace(/<!--[\s\S]*?-->/g, "");
  out = out.replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, "");

  // Links become `text (href)` so the model can follow them.
  out = out.replace(
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, label: string) => {
      const text = label.replace(/<[^>]+>/g, "").trim();
      return text ? `${text} (${href})` : href;
    },
  );

  out = out.replace(
    /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_m, level: string, body: string) =>
      `\n\n${"#".repeat(Number(level))} ${body.replace(/<[^>]+>/g, "").trim()}\n\n`,
  );

  out = out.replace(/<li\b[^>]*>/gi, "\n- ");
  out = out.replace(/<(br|hr)\b[^>]*>/gi, "\n");
  out = out.replace(/<\/(p|div|section|article|tr|ul|ol|table|h[1-6])>/gi, "\n\n");
  out = out.replace(/<[^>]+>/g, "");

  const entities: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#39;": "'",
    "&apos;": "'",
    "&nbsp;": " ",
  };
  out = out.replace(/&[a-z#0-9]+;/gi, (entity) => {
    if (entities[entity.toLowerCase()]) return entities[entity.toLowerCase()]!;
    const numeric = /^&#(\d+);$/.exec(entity);
    return numeric ? String.fromCodePoint(Number(numeric[1])) : entity;
  });

  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export const fetchTool = defineTool({
  name: "fetch",
  label: "Fetch URL",
  description:
    "Fetch a URL over HTTP(S). HTML is converted to readable text with link targets kept; " +
    "JSON and plain text are returned as-is. Responses are truncated to 100 KB.",
  readOnly: true,
  parameters: z.object({
    url: z.string().url(),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
  }),
  summarize: (args) => {
    try {
      return new URL(args.url).host;
    } catch {
      return args.url;
    }
  },
  // The host is the permission specifier (§7.3).
  specifier: (args) => {
    try {
      return new URL(args.url).host;
    } catch {
      return undefined;
    }
  },
  execute: async ({ url, method, headers, body }, tctx): Promise<ToolResult> => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return errorResult(`Not a valid URL: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return errorResult(`Only http and https are supported (got ${parsed.protocol}).`);
    }

    let response: Response;
    try {
      response = await fetch(parsed, {
        method: method ?? "GET",
        headers: { "user-agent": "Cobble/0.1", ...headers },
        body,
        signal: tctx.signal,
        redirect: "follow",
      });
    } catch (error) {
      return errorResult(
        `Request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    const raw = await response.text();

    let text: string;
    if (contentType.includes("html")) text = htmlToText(raw);
    else if (contentType.includes("json")) {
      try {
        text = JSON.stringify(JSON.parse(raw), null, 2);
      } catch {
        text = raw;
      }
    } else text = raw;

    const { text: clipped, truncated } = truncateHead(text, MAX_FETCH_BYTES);
    const header = `${response.status} ${response.statusText} · ${parsed.host}`;
    const notice = truncated ? `\n\n(truncated at ${MAX_FETCH_BYTES} bytes)` : "";

    return {
      content: [{ type: "text", text: `${header}\n\n${clipped}${notice}` }],
      isError: !response.ok,
      detail: { status: response.status, contentType, host: parsed.host, truncated },
    };
  },
});
