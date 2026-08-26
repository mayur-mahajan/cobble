/**
 * Skill loader (PLAN.md §9.2).
 *
 * Sources, later wins on a name conflict: built-in → user (`~/.cobble/skills`)
 * → project (`<cwd>/.cobble/skills`). Skills are pure data, so a hot reload is
 * just a re-scan — no fibers involved.
 */

import { basename, join } from "@std/path";
import {
  parseSkill,
  renderSkill,
  type SkillMeta,
  type SkillProblem,
  type SkillSource,
} from "./format.ts";

export interface SkillEntry {
  meta: SkillMeta;
  body: string;
}

export interface SkillService {
  list(): SkillMeta[];
  get(name: string): SkillMeta | undefined;
  readBody(name: string): string | undefined;
  /** Skills whose SKILL.md is invalid, so the UI can show them with a warning. */
  problems(): SkillProblem[];
  scan(): Promise<SkillMeta[]>;
  create(input: {
    name: string;
    description: string;
    instructions: string;
    argumentHint?: string;
    allowedTools?: string[];
    files?: Array<{ path: string; content: string }>;
  }): Promise<SkillMeta>;
  update(name: string, patch: { description?: string; instructions?: string }): Promise<SkillMeta>;
  remove(name: string): Promise<boolean>;
  /** Directory the user's own skills live in. */
  readonly userDir: string;
}

export interface SkillDirs {
  builtin: string;
  user: string;
  /** Per-session project directory; may not exist. */
  project?: string;
}

export class Skills implements SkillService {
  private entries = new Map<string, SkillEntry>();
  private issues: SkillProblem[] = [];

  /**
   * Notified after every scan — which every mutation ends with — so the plugin
   * can resync the per-skill slash commands without wrapping these methods.
   */
  constructor(private dirs: SkillDirs, private readonly onChange: () => void = () => {}) {}

  get userDir(): string {
    return this.dirs.user;
  }

  /** Point the loader at a new project directory (the session's cwd changed). */
  setProjectDir(dir: string | undefined): void {
    this.dirs = { ...this.dirs, project: dir };
  }

  list(): SkillMeta[] {
    return [...this.entries.values()]
      .map((e) => e.meta)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): SkillMeta | undefined {
    return this.entries.get(name)?.meta;
  }

  readBody(name: string): string | undefined {
    return this.entries.get(name)?.body;
  }

  problems(): SkillProblem[] {
    return [...this.issues];
  }

  async scan(): Promise<SkillMeta[]> {
    const next = new Map<string, SkillEntry>();
    const problems: SkillProblem[] = [];

    // Later sources shadow earlier ones by name.
    const sources: Array<[SkillSource, string | undefined]> = [
      ["builtin", this.dirs.builtin],
      ["user", this.dirs.user],
      ["project", this.dirs.project],
    ];

    for (const [source, dir] of sources) {
      if (!dir) continue;
      for (const entry of await readSkillDir(dir, source, problems)) {
        next.set(entry.meta.name, entry);
      }
    }

    this.entries = next;
    this.issues = problems;
    this.onChange();
    return this.list();
  }

  async create(input: Parameters<SkillService["create"]>[0]): Promise<SkillMeta> {
    const dir = join(this.dirs.user, input.name);
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(join(dir, "SKILL.md"), renderSkill(input));

    for (const file of input.files ?? []) {
      // Supporting files stay inside the skill directory.
      const relative = file.path.replace(/^[/\\]+/, "");
      if (relative.split(/[/\\]/).includes("..")) {
        throw new Error(`file path "${file.path}" must stay inside the skill directory`);
      }
      const target = join(dir, relative);
      await Deno.mkdir(join(target, ".."), { recursive: true });
      await Deno.writeTextFile(target, file.content);
    }

    await this.scan();
    const meta = this.get(input.name);
    if (!meta) throw new Error(`skill "${input.name}" did not load after being written`);
    return meta;
  }

  async update(
    name: string,
    patch: { description?: string; instructions?: string },
  ): Promise<SkillMeta> {
    const existing = this.entries.get(name);
    if (!existing) throw new Error(`no skill named "${name}"`);
    if (existing.meta.source === "builtin") {
      throw new Error(`"${name}" is a built-in skill and cannot be edited`);
    }

    await Deno.writeTextFile(
      join(existing.meta.dir, "SKILL.md"),
      renderSkill({
        name,
        description: patch.description ?? existing.meta.description,
        instructions: patch.instructions ?? existing.body,
        argumentHint: existing.meta.argumentHint,
        disableModelInvocation: existing.meta.disableModelInvocation,
        userInvocable: existing.meta.userInvocable,
        allowedTools: existing.meta.allowedTools,
      }),
    );

    await this.scan();
    return this.get(name)!;
  }

  async remove(name: string): Promise<boolean> {
    const existing = this.entries.get(name);
    if (!existing) return false;
    if (existing.meta.source === "builtin") {
      throw new Error(`"${name}" is a built-in skill and cannot be removed`);
    }
    await Deno.remove(existing.meta.dir, { recursive: true });
    await this.scan();
    return true;
  }
}

async function readSkillDir(
  dir: string,
  source: SkillSource,
  problems: SkillProblem[],
): Promise<SkillEntry[]> {
  const out: SkillEntry[] = [];

  let entries: Deno.DirEntry[];
  try {
    entries = [];
    for await (const entry of Deno.readDir(dir)) entries.push(entry);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      problems.push({ path: dir, message: String(error) });
    }
    return out;
  }

  for (const entry of entries) {
    if (!entry.isDirectory) continue;
    const skillDir = join(dir, entry.name);
    const path = join(skillDir, "SKILL.md");

    let text: string;
    try {
      text = await Deno.readTextFile(path);
    } catch {
      continue; // a directory without SKILL.md is simply not a skill
    }

    const result = parseSkill(text, basename(skillDir));
    if ("problem" in result) {
      problems.push({ path, message: result.problem });
      continue;
    }

    out.push({
      meta: { ...result.skill.meta, source, dir: skillDir, path },
      body: result.skill.body,
    });
  }

  return out;
}

/** `<available-skills>` block injected into the system prompt (§9.3). */
export const MAX_LISTED_SKILLS = 100;

export function availableSkillsBlock(skills: SkillMeta[]): string {
  const invocable = skills.filter((s) => !s.disableModelInvocation).slice(0, MAX_LISTED_SKILLS);
  if (invocable.length === 0) return "";

  const lines = invocable.map((s) => `${s.name} — ${s.description}`);
  return [
    "<available-skills>",
    "Procedures you can load with the `skill` tool when one fits the task.",
    ...lines,
    "</available-skills>",
  ].join("\n");
}
