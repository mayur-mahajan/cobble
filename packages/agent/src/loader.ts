/**
 * Profile loader (PLAN.md §10.2).
 *
 * Built-ins ship in `packages/agent/builtin/` and are copied into the user's
 * agents directory on first boot, so every profile is editable as a file. An
 * invalid `agent.yml` is *listed as invalid*, never thrown — a typo in one
 * profile must not make the others unselectable.
 */

import { fromFileUrl, join } from "@std/path";
import type { ModelRef } from "@cobble/ai";
import {
  type InvalidProfile,
  parseProfile,
  type Profile,
  type ProfileInfo,
  renderProfile,
  templateProfile,
} from "./profile.ts";

export interface AgentService {
  list(): ProfileInfo[];
  get(name: string): ProfileInfo | undefined;
  invalid(): InvalidProfile[];
  scan(): Promise<ProfileInfo[]>;
  create(profile: Profile, promptBody: string): Promise<ProfileInfo>;
  update(
    name: string,
    patch: Partial<Profile> & { promptBody?: string },
  ): Promise<ProfileInfo>;
  remove(name: string): Promise<boolean>;
  readonly dir: string;
}

/** Where the shipped profiles live. */
export function builtinProfilesDir(): string {
  return fromFileUrl(new URL("../builtin", import.meta.url));
}

export class Agents implements AgentService {
  readonly dir: string;
  private readonly builtinDir: string;
  private profiles = new Map<string, ProfileInfo>();
  private broken: InvalidProfile[] = [];

  constructor(options: { dir: string; builtinDir?: string; onChange?: () => void }) {
    this.dir = options.dir;
    this.builtinDir = options.builtinDir ?? builtinProfilesDir();
    this.onChange = options.onChange ?? (() => {});
  }

  private readonly onChange: () => void;

  list(): ProfileInfo[] {
    return [...this.profiles.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): ProfileInfo | undefined {
    return this.profiles.get(name);
  }

  invalid(): InvalidProfile[] {
    return [...this.broken];
  }

  /**
   * Copy the shipped profiles into the user's directory the first time, so they
   * are all editable the same way. An existing directory is never overwritten.
   */
  async installBuiltins(): Promise<string[]> {
    const installed: string[] = [];
    await Deno.mkdir(this.dir, { recursive: true });

    const entries: Deno.DirEntry[] = [];
    try {
      for await (const entry of Deno.readDir(this.builtinDir)) entries.push(entry);
    } catch {
      return installed;
    }

    for (const entry of entries) {
      if (!entry.isDirectory) continue;
      const target = join(this.dir, entry.name);
      try {
        await Deno.stat(target);
        continue; // already present — the user's copy wins
      } catch {
        // not there yet
      }

      await Deno.mkdir(target, { recursive: true });
      for (const file of ["agent.yml", "prompt.md"]) {
        try {
          await Deno.copyFile(join(this.builtinDir, entry.name, file), join(target, file));
        } catch {
          // a built-in without prompt.md uses an inline prompt
        }
      }
      installed.push(entry.name);
    }

    return installed;
  }

  async scan(): Promise<ProfileInfo[]> {
    const next = new Map<string, ProfileInfo>();
    const broken: InvalidProfile[] = [];
    const builtinNames = await this.builtinNames();

    const entries: Deno.DirEntry[] = [];
    try {
      for await (const entry of Deno.readDir(this.dir)) entries.push(entry);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }

    for (const entry of entries) {
      if (!entry.isDirectory) continue;
      const dir = join(this.dir, entry.name);

      let text: string;
      try {
        text = await Deno.readTextFile(join(dir, "agent.yml"));
      } catch {
        continue; // a directory without agent.yml is not a profile
      }

      const parsed = parseProfile(text, entry.name);
      if (!parsed.profile) {
        broken.push({ name: entry.name, dir, error: parsed.error ?? "invalid agent.yml" });
        continue;
      }

      const warnings = [...parsed.warnings];
      const { body, warning } = await readPromptBody(dir, parsed.profile.prompt);
      if (warning) warnings.push(warning);

      next.set(parsed.profile.name, {
        ...parsed.profile,
        dir,
        builtin: builtinNames.has(entry.name),
        promptBody: body,
        warnings,
      });
    }

    this.profiles = next;
    this.broken = broken;
    this.onChange();
    return this.list();
  }

  private async builtinNames(): Promise<Set<string>> {
    const names = new Set<string>();
    try {
      for await (const entry of Deno.readDir(this.builtinDir)) {
        if (entry.isDirectory) names.add(entry.name);
      }
    } catch {
      // no built-ins available (a trimmed build)
    }
    return names;
  }

  async create(profile: Profile, promptBody: string): Promise<ProfileInfo> {
    const dir = join(this.dir, profile.name);
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(join(dir, "agent.yml"), renderProfile(profile));
    await Deno.writeTextFile(join(dir, "prompt.md"), `${promptBody.trim()}\n`);

    await this.scan();
    const info = this.get(profile.name);
    if (!info) throw new Error(`profile "${profile.name}" did not load after being written`);
    return info;
  }

  async update(
    name: string,
    patch: Partial<Profile> & { promptBody?: string },
  ): Promise<ProfileInfo> {
    const existing = this.profiles.get(name);
    if (!existing) throw new Error(`no profile named "${name}"`);

    // Renaming would orphan the directory; that is a create + remove, so the
    // name is taken from the existing profile and never from the patch.
    const { promptBody, name: _ignoredName, ...profilePatch } = patch;
    const next: Profile = {
      description: existing.description,
      icon: existing.icon,
      color: existing.color,
      model: existing.model,
      reasoning: existing.reasoning,
      prompt: existing.prompt,
      tools: existing.tools,
      skills: existing.skills,
      mcp: existing.mcp,
      agentsMd: existing.agentsMd,
      permissionMode: existing.permissionMode,
      extraRules: existing.extraRules,
      ...profilePatch,
      name: existing.name,
    };

    await Deno.writeTextFile(join(existing.dir, "agent.yml"), renderProfile(next));
    if (promptBody !== undefined) {
      await Deno.writeTextFile(join(existing.dir, "prompt.md"), `${promptBody.trim()}\n`);
    }

    await this.scan();
    return this.get(name)!;
  }

  async remove(name: string): Promise<boolean> {
    const existing = this.profiles.get(name);
    if (!existing) return false;
    await Deno.remove(existing.dir, { recursive: true });
    await this.scan();
    return true;
  }

  /** Duplicate an existing profile under a new name (§13.2). */
  async duplicate(from: string, to: string): Promise<ProfileInfo> {
    const source = this.profiles.get(from);
    if (!source) throw new Error(`no profile named "${from}"`);
    return await this.create(
      { ...toProfile(source), name: to, description: `${source.description} (copy)` },
      source.promptBody,
    );
  }

  /** A blank profile for the editor's "New role" (§13.2). */
  template(name: string, model: ModelRef): Profile {
    return templateProfile(name, model);
  }
}

function toProfile(info: ProfileInfo): Profile {
  const { dir: _dir, builtin: _builtin, promptBody: _promptBody, warnings: _warnings, ...profile } =
    info;
  return profile;
}

/**
 * `prompt:` is either a path relative to the profile directory or literal text.
 * A path that does not resolve degrades to using the value as the prompt, with a
 * warning — a broken path should not leave the agent with no instructions.
 */
async function readPromptBody(
  dir: string,
  prompt: string,
): Promise<{ body: string; warning?: string }> {
  const looksLikePath = /\.(md|txt)$/i.test(prompt.trim()) && !prompt.includes("\n");
  if (!looksLikePath) return { body: prompt };

  try {
    return { body: (await Deno.readTextFile(join(dir, prompt))).trim() };
  } catch {
    return {
      body: "",
      warning: `prompt file "${prompt}" was not found in ${dir}; the system prompt is empty`,
    };
  }
}
