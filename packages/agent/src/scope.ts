/**
 * Profile scoping (PLAN.md §10.2).
 *
 * **The locked base capability set is present in every profile and cannot be
 * removed.** A profile *adds* to it and *restricts* behaviour with permission
 * rules — never by taking a tool away. That is what lets every profile operate
 * on files when the person permits it, and it is why the settings UI renders the
 * base set with a lock (§13.2).
 */

import type { ModelRef } from "@cobble/ai";
import type { AnyToolDef } from "@cobble/loop";
import type { SkillMeta } from "@cobble/skills";
import type { Profile, ProfileRule } from "./profile.ts";

/**
 * The single authority for what every profile always has (§10.2).
 *
 * - File operations, so a profile can always read and write when permitted.
 * - `ask_user`, so it can always turn a guess into a question.
 * - `skill`, so procedures are always reachable.
 *
 * Session persistence, compaction, slash commands, and the MCP client are
 * infrastructure: active regardless of profile, and not tools at all.
 */
export const BASE_TOOLS: readonly string[] = [
  "read",
  "write",
  "edit",
  "ls",
  "glob",
  "grep",
  "ask_user",
  "skill",
];

/** Glob over a flat name: `*` matches any run of characters. */
export function nameMatches(pattern: string, value: string): boolean {
  if (pattern === "*") return true;
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+^${}()|[\]\\?]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`).test(value);
}

export interface ResolvedProfile {
  name: string;
  description: string;
  icon: string;
  color: string;
  model: ModelRef;
  reasoning: Profile["reasoning"];
  /** Assembled system prompt body (the environment block is added per step). */
  promptBody: string;
  /** BASE_TOOLS ∪ the expansion of `tools:` globs. Always a superset of the base. */
  toolNames: string[];
  /** Built-in skills ∪ the expansion of `skills:` globs. */
  skillNames: string[];
  /** MCP servers to connect for this profile. */
  mcpServers: string[];
  agentsMd: boolean;
  permissionMode?: Profile["permissionMode"];
  extraRules: ProfileRule[];
}

export interface ScopeInputs {
  profile: Profile;
  promptBody: string;
  /** Everything currently registered — MCP and extension tools included. */
  availableTools: AnyToolDef[];
  availableSkills: SkillMeta[];
  availableMcpServers: string[];
}

/**
 * Resolve a profile against what is actually registered right now.
 *
 * A base tool that is not registered is still listed: its absence is a wiring
 * problem to surface, not a silent capability change.
 */
export function resolveProfile(inputs: ScopeInputs): ResolvedProfile {
  const { profile } = inputs;
  const registered = inputs.availableTools.map((t) => t.name);

  const optional = registered.filter((name) =>
    profile.tools.some((pattern) => nameMatches(pattern, name))
  );
  const toolNames = [...new Set([...BASE_TOOLS, ...optional])].sort();

  // Built-in skills are always included, whatever the globs say (§10.2).
  const skillNames = [
    ...new Set(
      inputs.availableSkills
        .filter((skill) =>
          skill.source === "builtin" ||
          profile.skills.some((pattern) => nameMatches(pattern, skill.name))
        )
        .map((skill) => skill.name),
    ),
  ].sort();

  const mcpServers = inputs.availableMcpServers
    .filter((server) => profile.mcp.some((pattern) => nameMatches(pattern, server)))
    .sort();

  return {
    name: profile.name,
    description: profile.description,
    icon: profile.icon,
    color: profile.color,
    model: profile.model,
    reasoning: profile.reasoning,
    promptBody: inputs.promptBody,
    toolNames,
    skillNames,
    mcpServers,
    agentsMd: profile.agentsMd,
    permissionMode: profile.permissionMode,
    extraRules: profile.extraRules,
  };
}

/** Is this tool always present, whatever the profile says? */
export function isBaseTool(name: string): boolean {
  return BASE_TOOLS.includes(name);
}

export interface EnvironmentBlockInput {
  cwd: string;
  profileName: string;
  /** Injected so a snapshot test can pin the block. */
  now?: Date;
  platform?: string;
}

/** The environment block, second section of the assembled prompt (§10.1). */
export function environmentBlock(input: EnvironmentBlockInput): string {
  const now = input.now ?? new Date();
  return [
    "<environment>",
    `Working directory: ${input.cwd}`,
    `Platform: ${input.platform ?? Deno.build.os}`,
    `Today: ${now.toISOString().slice(0, 10)}`,
    `Agent profile: ${input.profileName}`,
    "</environment>",
  ].join("\n");
}

/**
 * Assemble the system prompt (§10.1), in order:
 *   1. `prompt.md` body
 *   2. environment block
 *   3. AGENTS.md chain
 *   4. `<available-skills>` — appended later by the skills plugin's own hook
 */
export function assemblePrompt(input: {
  promptBody: string;
  environment: string;
  agentsMd?: string;
}): string {
  return [input.promptBody.trim(), input.environment, input.agentsMd?.trim()]
    .filter((section): section is string => Boolean(section && section.length > 0))
    .join("\n\n");
}
