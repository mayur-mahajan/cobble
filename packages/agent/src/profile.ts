/**
 * Agent profile format (PLAN.md §10.1, docs/profile-format.md).
 *
 * A profile is a directory holding `agent.yml` and `prompt.md`. Unknown keys are
 * a *warning*, not an error, so a file written by a newer version still loads.
 */

import { z } from "zod";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";

export const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

const ModelRefSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
});

const RuleSchema = z.object({
  tool: z.string().min(1),
  specifier: z.string().optional(),
  action: z.enum(["allow", "deny", "ask"]),
});

/**
 * Strict shape. Parsed with `.loose()` at the call site so unknown keys survive
 * as a warning rather than rejecting the file.
 */
export const ProfileSchema = z.object({
  name: z.string().regex(PROFILE_NAME_PATTERN),
  description: z.string().default(""),
  icon: z.string().default("sparkles"),
  color: z.string().default("#5E6AD2"),
  model: ModelRefSchema,
  reasoning: z.enum(["off", "low", "medium", "high"]).default("medium"),
  /** Path relative to the profile dir, or literal prompt text. */
  prompt: z.string().default("prompt.md"),
  /** Optional tools *added on top of* the locked base set (§10.2). */
  tools: z.array(z.string()).default([]),
  /** Globs against skill names; built-ins are always included. */
  skills: z.array(z.string()).default(["*"]),
  /** Which mcp.json servers to connect for this profile. */
  mcp: z.array(z.string()).default(["*"]),
  agentsMd: z.boolean().default(true),
  permissionMode: z.enum(["ask", "acceptEdits", "readOnly"]).optional(),
  /** How a profile *restricts* — never by removing base tools (§10.2). */
  extraRules: z.array(RuleSchema).default([]),
});

export type Profile = z.infer<typeof ProfileSchema>;
export type ProfileRule = z.infer<typeof RuleSchema>;

export interface ProfileInfo extends Profile {
  dir: string;
  /** `true` when the profile ships with Cobble and is copied to the user dir. */
  builtin: boolean;
  /** Resolved system prompt body. */
  promptBody: string;
  /** Non-fatal problems: unknown keys, a missing prompt.md, and so on. */
  warnings: string[];
}

export interface InvalidProfile {
  name: string;
  dir: string;
  error: string;
}

const KNOWN_KEYS = new Set(Object.keys(ProfileSchema.shape));

export interface ParseResult {
  profile?: Profile;
  warnings: string[];
  error?: string;
}

/** Parse `agent.yml`. Unknown keys warn; a schema violation is an error. */
export function parseProfile(text: string, expectedName?: string): ParseResult {
  const warnings: string[] = [];

  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    return { warnings, error: `agent.yml is not valid YAML: ${(error as Error).message}` };
  }
  if (typeof raw !== "object" || raw === null) {
    return { warnings, error: "agent.yml must be a mapping" };
  }

  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (!KNOWN_KEYS.has(key)) {
      warnings.push(`unknown key "${key}" — ignored (kept for forward compatibility)`);
    }
  }

  const parsed = ProfileSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    return { warnings, error: detail };
  }

  if (expectedName && parsed.data.name !== expectedName) {
    return {
      warnings,
      error: `name "${parsed.data.name}" must match the directory "${expectedName}"`,
    };
  }

  return { profile: parsed.data, warnings };
}

/** Serialise a profile back to `agent.yml`, in the plan's field order. */
export function renderProfile(profile: Profile): string {
  const ordered: Record<string, unknown> = {
    name: profile.name,
    description: profile.description,
    icon: profile.icon,
    color: profile.color,
    model: profile.model,
    reasoning: profile.reasoning,
    prompt: profile.prompt,
    tools: profile.tools,
    skills: profile.skills,
    mcp: profile.mcp,
    agentsMd: profile.agentsMd,
  };
  if (profile.permissionMode) ordered.permissionMode = profile.permissionMode;
  if (profile.extraRules.length > 0) ordered.extraRules = profile.extraRules;

  return stringifyYaml(ordered, { lineWidth: 100 });
}

/** A blank profile the editor and `/agent new` start from (§13.2). */
export function templateProfile(name: string, model: Profile["model"]): Profile {
  return ProfileSchema.parse({
    name,
    description: `The ${name} assistant`,
    model,
  });
}
