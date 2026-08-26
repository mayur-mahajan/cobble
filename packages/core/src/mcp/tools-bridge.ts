/**
 * MCP → Cobble bridges (PLAN.md §8.6).
 *
 * Tools become `mcp__<server>__<tool>` ToolDefs; prompts become
 * `/mcp:<server>:<prompt>` commands producing `{kind:"prompt"}` outcomes.
 */

import { z } from "zod";
import type { AnyToolDef, ToolContent, ToolResult } from "@cobble/loop";
import { defineTool } from "@cobble/loop";
import type { McpConnection, McpContent, McpPrompt, McpTool } from "./client.ts";
import type { CommandSpec } from "../commands/service.ts";

/** MCP tool names allow characters Cobble's `^[a-z][a-z0-9_]*$` does not. */
export function sanitizeSegment(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "tool";
}

export function mcpToolName(server: string, tool: string): string {
  return `mcp__${sanitizeSegment(server)}__${sanitizeSegment(tool)}`;
}

function mapContent(content: McpContent[]): ToolContent[] {
  const out: ToolContent[] = [];
  for (const item of content) {
    if (item.type === "text" && typeof item.text === "string") {
      out.push({ type: "text", text: item.text });
    } else if (item.type === "image" && item.data) {
      out.push({ type: "image", mediaType: item.mimeType ?? "image/png", data: item.data });
    } else if (item.type === "resource") {
      const resource = item as unknown as { resource?: { text?: string; uri?: string } };
      const text = resource.resource?.text ?? resource.resource?.uri;
      if (text) out.push({ type: "text", text });
    }
  }
  if (out.length === 0) out.push({ type: "text", text: "(no content)" });
  return out;
}

/**
 * Wrap one MCP tool. The JSON Schema the server publishes is passed through
 * verbatim; `parameters` accepts any object because the server does its own
 * validation and rejecting locally would only hide its error message.
 */
export function bridgeTool(connection: McpConnection, tool: McpTool): AnyToolDef {
  const name = mcpToolName(connection.name, tool.name);
  const passthrough = z.looseObject({});

  return defineTool({
    name,
    label: `${connection.name} · ${tool.name}`,
    description: tool.description ?? `The ${tool.name} tool from the ${connection.name} server.`,
    parameters: passthrough,
    // The model sees the server's own schema, not the passthrough.
    inputSchema: tool.inputSchema,
    // Namespaced name is the permission specifier, so `mcp__linear__*` works.
    specifier: () => name,
    summarize: (args) => {
      const keys = Object.keys(args as Record<string, unknown>);
      return keys.length ? `${tool.name}(${keys.slice(0, 3).join(", ")})` : tool.name;
    },
    execute: async (args, tctx): Promise<ToolResult> => {
      try {
        const result = await connection.callTool(
          tool.name,
          args as Record<string, unknown>,
          tctx.signal,
        );
        return { content: mapContent(result.content), isError: result.isError || undefined };
      } catch (error) {
        return {
          content: [{
            type: "text",
            text: `${connection.name} · ${tool.name} failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          }],
          isError: true,
        };
      }
    },
  });
}

/** Wrap one MCP prompt as a slash command. */
export function bridgePrompt(connection: McpConnection, prompt: McpPrompt): CommandSpec {
  return {
    name: `mcp:${connection.name}:${prompt.name}`,
    description: prompt.description ?? `The ${prompt.name} prompt from ${connection.name}`,
    argumentHint: (prompt.arguments ?? []).map((a) => `<${a.name}>`).join(" "),
    args: (prompt.arguments ?? []).map((a) => ({
      name: a.name,
      description: a.description ?? "",
      required: a.required,
    })),
    run: async ({ args }) => {
      const named: Record<string, string> = {};
      (prompt.arguments ?? []).forEach((arg, index) => {
        const value = args[index];
        if (value !== undefined) named[arg.name] = value;
      });

      try {
        const text = await connection.getPrompt(prompt.name, named);
        return { kind: "prompt", parts: [{ type: "text", text }] };
      } catch (error) {
        return {
          kind: "message",
          text: `Could not load ${prompt.name}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
    },
  };
}
