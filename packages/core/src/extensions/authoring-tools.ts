/**
 * Agent-facing extension authoring tools (PLAN.md §8.4).
 *
 * This, plus skill authoring (§9.3), is how the agent builds its own tools. The
 * permission prompt at install is the trust boundary: extensions run in-process
 * with the app's full permissions in v1 (documented in docs/extension-api.md).
 */

import { z } from "zod";
import { defineTool, errorResult, type ToolResult } from "@cobble/loop";
import type { ExtensionService } from "./loader.ts";
import { validateExtensionCode } from "./loader.ts";
import { allowedImportsSentence } from "./imports.ts";
import { renderTemplate } from "./manifest.ts";
import type { PermissionService } from "../permissions/service.ts";

export interface AuthoringDeps {
  extensions: ExtensionService;
  permissions: PermissionService;
}

export function createExtensionTools(deps: AuthoringDeps) {
  const extensionCreate = defineTool({
    name: "extension_create",
    label: "Create extension",
    description:
      "Write a new extension that adds tools, commands, or hooks to this app. The code's " +
      "default export is a kernel plugin receiving `ctx`. Use this when a capability you need " +
      "does not exist yet and would be useful again later. Requires the person's approval. " +
      allowedImportsSentence(),
    parameters: z.object({
      name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits, and dashes"),
      description: z.string().min(1).describe("One line, shown to the person when approving"),
      code: z.string().min(1).describe("Full contents of main.ts, with a default export"),
    }),
    summarize: (args) => args.name,
    execute: async ({ name, description, code }, tctx): Promise<ToolResult> => {
      if (deps.extensions.get(name)) {
        return errorResult(
          `An extension named "${name}" already exists. Use extension_reload after editing it, ` +
            `or choose another name.`,
        );
      }

      const problem = await validateExtensionCode(code);
      if (problem) return errorResult(`The extension code was rejected: ${problem}`);

      const decision = await deps.permissions.request({
        toolName: "extension_create",
        specifier: name,
        summary: `Create extension "${name}" — ${description}. It can register new tools.`,
        args: { name, description },
        sessionId: tctx.sessionId ?? "",
      });
      if (decision === "deny") {
        return errorResult(`Declined: the extension "${name}" was not created.`);
      }

      try {
        const info = await deps.extensions.create({ name, description, code });
        if (info.status === "failed") {
          return errorResult(`Extension "${name}" was written but failed to load: ${info.error}`);
        }
        const added = info.registered;
        const detail = added && (added.tools.length || added.commands.length)
          ? ` Registered ${
            [
              added.tools.length ? `tools: ${added.tools.join(", ")}` : "",
              added.commands.length ? `commands: ${added.commands.join(", ")}` : "",
            ].filter(Boolean).join("; ")
          }.`
          : "";
        return {
          content: [{ type: "text", text: `Created extension "${name}".${detail}` }],
          detail: info,
        };
      } catch (error) {
        return errorResult(
          `Could not create "${name}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  });

  const extensionList = defineTool({
    name: "extension_list",
    label: "List extensions",
    description: "List installed extensions with their status and what they registered.",
    readOnly: true,
    parameters: z.object({}),
    execute: (): Promise<ToolResult> => {
      const all = deps.extensions.list();
      if (all.length === 0) {
        return Promise.resolve({
          content: [{ type: "text", text: "No extensions are installed." }],
        });
      }
      const lines = all.map((e) => {
        const registered = e.registered?.tools.length
          ? ` · tools: ${e.registered.tools.join(", ")}`
          : "";
        const error = e.error ? ` · ${e.error}` : "";
        return `${e.name} (${e.status})${registered}${error}\n  ${e.description}`;
      });
      return Promise.resolve({
        content: [{ type: "text", text: lines.join("\n") }],
        detail: all,
      });
    },
  });

  const extensionReload = defineTool({
    name: "extension_reload",
    label: "Reload extension",
    description:
      "Re-import an extension after editing its files. Its previous registrations are removed " +
      "first, so this is safe to call repeatedly.",
    parameters: z.object({ name: z.string() }),
    summarize: (args) => args.name,
    execute: async ({ name }): Promise<ToolResult> => {
      const info = await deps.extensions.reload(name);
      if (!info) return errorResult(`No extension named "${name}".`);
      if (info.status === "failed") {
        return errorResult(`Extension "${name}" failed to load: ${info.error}`);
      }
      return { content: [{ type: "text", text: `Reloaded "${name}" (${info.status}).` }] };
    },
  });

  const extensionRemove = defineTool({
    name: "extension_remove",
    label: "Remove extension",
    description: "Delete an extension and everything it registered. Requires approval.",
    parameters: z.object({ name: z.string() }),
    summarize: (args) => args.name,
    execute: async ({ name }, tctx): Promise<ToolResult> => {
      if (!deps.extensions.get(name)) return errorResult(`No extension named "${name}".`);

      const decision = await deps.permissions.request({
        toolName: "extension_remove",
        specifier: name,
        summary: `Delete extension "${name}" and its files`,
        args: { name },
        sessionId: tctx.sessionId ?? "",
      });
      if (decision === "deny") return errorResult(`Declined: "${name}" was not removed.`);

      const removed = await deps.extensions.remove(name);
      return removed
        ? { content: [{ type: "text", text: `Removed "${name}".` }] }
        : errorResult(`Could not remove "${name}".`);
    },
  });

  return [extensionCreate, extensionList, extensionReload, extensionRemove];
}

export { renderTemplate };
