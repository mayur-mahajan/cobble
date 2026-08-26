/** Fixture-driven fetch stub shared by the provider tests (PLAN.md §5.7). */

import { setFetch } from "../src/http.ts";
import { sseBody } from "../src/sse.ts";
import type { ChatRequest, ModelInfo, StreamEvent } from "../src/types.ts";

export interface CapturedRequest {
  url: string;
  init: RequestInit;
  body: unknown;
}

export interface FixtureFetch {
  captured: CapturedRequest[];
  restore: () => void;
}

export async function readFixture(provider: string, name: string): Promise<string> {
  const url = new URL(`./fixtures/${provider}/${name}.sse`, import.meta.url);
  return await Deno.readTextFile(url);
}

/** Serve one SSE fixture and record what was posted. */
export function fixtureFetch(sse: string, status = 200): FixtureFetch {
  const captured: CapturedRequest[] = [];
  const restore = setFetch((input, init) => {
    captured.push({
      url: String(input),
      init: init ?? {},
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (status !== 200) {
      return Promise.resolve(
        new Response(JSON.stringify({ error: { message: "boom" } }), { status }),
      );
    }
    return Promise.resolve(
      new Response(sseBody(sse), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );
  });
  return { captured, restore };
}

/** Serve a queue of responses; each call shifts one. Useful for retry tests. */
export function queuedFetch(
  responses: Array<{ sse?: string; status?: number; headers?: Record<string, string> }>,
): FixtureFetch {
  const captured: CapturedRequest[] = [];
  let index = 0;
  const restore = setFetch((input, init) => {
    captured.push({
      url: String(input),
      init: init ?? {},
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const next = responses[Math.min(index++, responses.length - 1)]!;
    if (next.status && next.status !== 200) {
      return Promise.resolve(
        new Response(JSON.stringify({ error: { message: "transient" } }), {
          status: next.status,
          headers: next.headers,
        }),
      );
    }
    return Promise.resolve(
      new Response(sseBody(next.sse ?? ""), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );
  });
  return { captured, restore };
}

export async function collect(stream: AsyncGenerator<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

/** Compact, snapshot-friendly rendering of a stream. */
export function summarize(events: StreamEvent[]): string[] {
  return events.map((event) => {
    switch (event.type) {
      case "start":
        return `start ${event.model.provider}/${event.model.model}`;
      case "text-delta":
        return `text-delta[${event.id}] ${JSON.stringify(event.delta)}`;
      case "reasoning-delta":
        return `reasoning-delta[${event.id}] ${JSON.stringify(event.delta)}`;
      case "reasoning-end":
        return `reasoning-end[${event.id}]${event.signature ? ` sig=${event.signature}` : ""}`;
      case "tool-call-start":
        return `tool-call-start[${event.id}] ${event.toolName} #${event.toolCallId}`;
      case "tool-call-delta":
        return `tool-call-delta[${event.id}] ${JSON.stringify(event.argsTextDelta)}`;
      case "tool-call-end":
        return `tool-call-end[${event.id}] ${JSON.stringify(event.args)}`;
      case "finish":
        return `finish ${event.finishReason} in=${event.usage.inputTokens} out=${event.usage.outputTokens} ` +
          `cached=${event.usage.cachedInputTokens} write=${event.usage.cacheWriteTokens} ` +
          `reasoning=${event.usage.reasoningTokens} cost=${event.cost.total.toFixed(6)}`;
      case "error":
        return `error ${event.error.code}`;
      default:
        return `${event.type}[${"id" in event ? event.id : ""}]`;
    }
  });
}

/** The canonical request used by every request-shape test (PLAN.md §5.7). */
export function canonicalRequest(model: ModelRefLike): ChatRequest {
  return {
    model,
    messages: [
      { role: "system", content: [{ type: "text", text: "You are Cobble." }] },
      { role: "user", content: [{ type: "text", text: "Read a.ts" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "I should read it.", signature: "sig-1" },
          { type: "tool-call", toolCallId: "call_1", toolName: "read", args: { path: "a.ts" } },
        ],
      },
      {
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: "call_1",
          toolName: "read",
          content: [{ type: "text", text: "1\texport const a = 1;" }],
        }],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "What does it export?" },
          { type: "image", mediaType: "image/png", data: "AAAA" },
        ],
      },
    ],
    tools: [{
      name: "read",
      description: "Read a file",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, offset: { type: "number" } },
        required: ["path"],
      },
    }],
    reasoning: { effort: "medium" },
    maxOutputTokens: 4096,
    temperature: 0.2,
  };
}

interface ModelRefLike {
  provider: string;
  model: string;
}

export const MOCK_MODEL_INFO: ModelInfo = {
  ref: { provider: "x", model: "x" },
  displayName: "x",
  contextWindow: 100000,
  maxOutputTokens: 8192,
  pricing: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 },
  supports: { tools: true, images: true, reasoning: true, promptCaching: true },
};
