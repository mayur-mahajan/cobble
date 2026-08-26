/**
 * Shared provider plumbing: the fetch seam, HTTP → AiError mapping, and the
 * tolerant tool-argument JSON parser (PLAN.md §5.1, §5.5).
 */

import { AiError, type AiErrorCode } from "./types.ts";

/** Injectable fetch so tests can serve `.sse` fixtures without a network. */
export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

let currentFetch: FetchLike = globalThis.fetch.bind(globalThis);

/** Swap the fetch implementation (tests). Returns a restore function. */
export function setFetch(next: FetchLike): () => void {
  const previous = currentFetch;
  currentFetch = next;
  return () => {
    currentFetch = previous;
  };
}

export function getFetch(): FetchLike {
  return currentFetch;
}

function retryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function codeForStatus(status: number, body: string): AiErrorCode {
  if (status === 401 || status === 403) return "E_AUTH";
  if (status === 429) return "E_RATE_LIMIT";
  if (status === 529 || status === 503) return "E_OVERLOADED";
  if (status >= 500) return "E_OVERLOADED";
  if (status === 400 || status === 422) {
    return /context length|maximum context|too many tokens|token limit|prompt is too long/i
        .test(body)
      ? "E_CONTEXT_LENGTH"
      : "E_BAD_REQUEST";
  }
  if (status === 404) return "E_BAD_REQUEST";
  return "E_PROVIDER";
}

/** Extract the most useful message a provider error body offers. */
function messageFromBody(body: string): string {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const error = parsed.error as Record<string, unknown> | undefined;
    const message = (error?.message ?? parsed.message) as string | undefined;
    if (typeof message === "string" && message.length > 0) return message;
  } catch {
    // Not JSON — fall through to the raw text.
  }
  return body.slice(0, 400) || "no response body";
}

export async function httpError(res: Response, provider: string): Promise<AiError> {
  const body = await res.text().catch(() => "");
  const code = codeForStatus(res.status, body);
  return new AiError(code, `${provider}: ${messageFromBody(body)}`, {
    provider,
    status: res.status,
    retryAfterMs: retryAfterMs(res.headers),
  });
}

/** Wrap a transport failure, preserving abort as its own code. */
export function transportError(error: unknown, provider: string): AiError {
  if (error instanceof AiError) return error;
  if (error instanceof DOMException && error.name === "AbortError") {
    return new AiError("E_ABORTED", `${provider}: request aborted`, { provider, cause: error });
  }
  if (error instanceof Error && error.name === "AbortError") {
    return new AiError("E_ABORTED", `${provider}: request aborted`, { provider, cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new AiError("E_NETWORK", `${provider}: ${message}`, { provider, cause: error });
}

/**
 * Close a truncated JSON document so a partially-streamed tool call can still
 * be read. Only structural repair — never invents values.
 */
export function repairJson(text: string): string {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (const ch of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") stack.pop();
  }

  let out = text;
  if (escaped) out = out.slice(0, -1);
  if (inString) out += '"';
  // A trailing key with no value, or a dangling comma, cannot be repaired
  // structurally — drop it and close what remains.
  out = out.replace(/,\s*$/, "").replace(/:\s*$/, ": null").replace(
    /[{[]\s*"[^"]*$/,
    (m) => m[0] === "{" ? "{" : "[",
  );
  for (let i = stack.length - 1; i >= 0; i--) out += stack[i] === "{" ? "}" : "]";
  return out;
}

/**
 * Parse accumulated tool-call argument text. Falls back to structural repair for
 * a truncated stream; a genuinely malformed payload raises `E_BAD_TOOL_JSON`.
 */
export function parseToolArgs(text: string, provider: string, toolName: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    try {
      return JSON.parse(repairJson(trimmed));
    } catch (error) {
      throw new AiError(
        "E_BAD_TOOL_JSON",
        `${provider}: tool "${toolName}" produced unparseable arguments: ${trimmed.slice(0, 200)}`,
        { provider, cause: error },
      );
    }
  }
}

/** Merge default and caller headers, dropping undefined values. */
export function mergeHeaders(...sources: Array<Record<string, string> | undefined>): HeadersInit {
  const out: Record<string, string> = {};
  for (const source of sources) {
    if (!source) continue;
    for (const [k, v] of Object.entries(source)) {
      if (v !== undefined) out[k] = v;
    }
  }
  return out;
}

/** Strip a trailing slash so `${base}/v1/...` never double-slashes. */
export function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}
