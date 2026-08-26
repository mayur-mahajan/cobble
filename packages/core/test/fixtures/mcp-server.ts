#!/usr/bin/env -S deno run -A
/**
 * Fixture MCP server (PLAN.md §8.6 tests) — stdio, one `echo` tool and one
 * `greet` prompt. Kept deliberately tiny so the test asserts the bridge, not
 * the server.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolRequest, GetPromptRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "fixture", version: "0.1.0" },
  { capabilities: { tools: {}, prompts: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [{
    name: "echo",
    description: "Echo the given text back",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "What to echo" },
        upper: { type: "boolean", description: "Uppercase the result" },
      },
      required: ["text"],
      additionalProperties: false,
    },
  }],
}));

server.setRequestHandler(CallToolRequestSchema, (request: CallToolRequest) => {
  if (request.params.name !== "echo") {
    return {
      content: [{ type: "text", text: `no tool named ${request.params.name}` }],
      isError: true,
    };
  }
  const args = (request.params.arguments ?? {}) as { text?: string; upper?: boolean };
  const text = String(args.text ?? "");
  return { content: [{ type: "text", text: args.upper ? text.toUpperCase() : text }] };
});

server.setRequestHandler(ListPromptsRequestSchema, () => ({
  prompts: [{
    name: "greet",
    description: "Draft a greeting",
    arguments: [{ name: "name", description: "Who to greet", required: true }],
  }],
}));

server.setRequestHandler(GetPromptRequestSchema, (request: GetPromptRequest) => ({
  messages: [{
    role: "user",
    content: {
      type: "text",
      text: `Write a short greeting for ${request.params.arguments?.name ?? "someone"}.`,
    },
  }],
}));

await server.connect(new StdioServerTransport());
