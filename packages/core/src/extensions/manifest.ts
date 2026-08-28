/** Extension manifest (PLAN.md §8.4). */

import { z } from "zod";

export const ManifestSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits, and dashes"),
  version: z.string().default("0.1.0"),
  description: z.string().default(""),
  entry: z.string().default("main.ts"),
  enabled: z.boolean().default(true),
});

export type Manifest = z.infer<typeof ManifestSchema>;

export interface ExtensionInfo extends Manifest {
  dir: string;
  /** `active` once its fiber loaded; `failed` carries the reason. */
  status: "active" | "disabled" | "failed" | "pending";
  error?: string;
  /** Tools and commands the extension registered, for the manager UI (§13.3). */
  registered?: { tools: string[]; commands: string[] };
}

export const TEMPLATE_MAIN_TS = `/**
 * Cobble extension.
 *
 * The default export is a kernel plugin: it receives the context and may
 * register tools, commands, and hooks. Everything registered through \`ctx\` is
 * removed automatically when the extension is disabled or reloaded.
 *
 * Imports are limited to what the app already bundles — a release is a single
 * binary and cannot download packages. The list is in docs/extension-api.md.
 */
import { z } from "zod";

export default {
  name: "EXTENSION_NAME",
  inject: ["tools"],
  apply: (ctx) => {
    ctx.effect(() =>
      ctx.tools.register({
        name: "EXTENSION_TOOL",
        description: "Describe what this tool does, for the model.",
        parameters: z.object({
          input: z.string().describe("What to operate on"),
        }),
        readOnly: true,
        execute: (args) =>
          Promise.resolve({ content: [{ type: "text", text: \`got \${args.input}\` }] }),
      }), "tool EXTENSION_TOOL");
  },
};
`;

export function renderTemplate(name: string): string {
  const toolName = name.replaceAll("-", "_");
  return TEMPLATE_MAIN_TS
    .replaceAll("EXTENSION_NAME", name)
    .replaceAll("EXTENSION_TOOL", toolName);
}
