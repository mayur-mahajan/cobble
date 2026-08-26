/**
 * Server-Sent Events parsing over web streams (PLAN.md §5.4).
 *
 * Every provider uses this — raw `fetch` rather than a vendor SDK keeps the
 * bundle small, the behaviour debuggable, and works identically under
 * `deno desktop`.
 */

export interface SseMessage {
  event?: string;
  data: string;
  id?: string;
  retry?: number;
}

/**
 * Parse an SSE body into messages, per the WHATWG spec: `\r\n`/`\r`/`\n` line
 * endings, multi-line `data:` accumulation, `:` comments, and the conventional
 * `[DONE]` sentinel (yielded like any other datum — callers decide).
 */
export async function* parseSse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseMessage> {
  const decoder = new TextDecoder();
  const reader = body.getReader();

  let buffer = "";
  let dataLines: string[] = [];
  let eventName: string | undefined;
  let lastId: string | undefined;
  let retry: number | undefined;

  const flush = (): SseMessage | undefined => {
    if (dataLines.length === 0) {
      eventName = undefined;
      return undefined;
    }
    const message: SseMessage = { data: dataLines.join("\n") };
    if (eventName !== undefined) message.event = eventName;
    if (lastId !== undefined) message.id = lastId;
    if (retry !== undefined) message.retry = retry;
    dataLines = [];
    eventName = undefined;
    return message;
  };

  const handleLine = (line: string): SseMessage | undefined => {
    if (line === "") return flush();
    if (line.startsWith(":")) return undefined; // comment / keep-alive

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    switch (field) {
      case "event":
        eventName = value;
        break;
      case "data":
        dataLines.push(value);
        break;
      case "id":
        if (!value.includes("\0")) lastId = value;
        break;
      case "retry": {
        const n = Number(value);
        if (Number.isInteger(n)) retry = n;
        break;
      }
      default:
        break; // unknown field: ignore
    }
    return undefined;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // Split on any of \r\n, \n, \r while keeping a trailing partial line.
      let index: number;
      while ((index = buffer.search(/\r\n|\n|\r/)) !== -1) {
        const line = buffer.slice(0, index);
        const sepLength = buffer.startsWith("\r\n", index) ? 2 : 1;
        buffer = buffer.slice(index + sepLength);
        const message = handleLine(line);
        if (message) yield message;
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      const message = handleLine(buffer);
      if (message) yield message;
    }
    // A body that ends without a blank line still delivers its last event.
    const tail = flush();
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}

/** Build an SSE body from literal text — used by fixture-driven tests. */
export function sseBody(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}
