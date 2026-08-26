/**
 * SKILL.md format (PLAN.md §9.1) — the Agent Skills standard.
 *
 * A skill is a directory containing `SKILL.md` plus whatever supporting files it
 * needs. The frontmatter is validated; a bad file is *reported*, never thrown,
 * so one malformed skill cannot take the list down.
 */

import { z } from "zod";
import { extract as extractFrontMatter } from "@std/front-matter/yaml";

export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export const FrontmatterSchema = z.object({
  name: z.string().regex(SKILL_NAME_PATTERN, "lowercase letters, digits, and dashes"),
  description: z.string().min(1).max(1024),
  "argument-hint": z.string().optional(),
  "disable-model-invocation": z.boolean().default(false),
  "user-invocable": z.boolean().default(true),
  "allowed-tools": z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

export type Frontmatter = z.infer<typeof FrontmatterSchema>;

export type SkillSource = "builtin" | "user" | "project";

export interface SkillMeta {
  name: string;
  description: string;
  argumentHint?: string;
  /** `true` ⇒ the model may not invoke it; the person still can via `/name`. */
  disableModelInvocation: boolean;
  userInvocable: boolean;
  /** Turn-scoped tool allowlist while the skill is active. */
  allowedTools?: string[];
  metadata: Record<string, unknown>;
  source: SkillSource;
  /** Absolute directory; the model is told this so it can read supporting files. */
  dir: string;
  path: string;
}

export interface ParsedSkill {
  meta: Omit<SkillMeta, "source" | "dir" | "path">;
  body: string;
}

export interface SkillProblem {
  path: string;
  message: string;
}

/** Parse a SKILL.md. Returns the problem rather than throwing (§9.3 tests). */
export function parseSkill(
  text: string,
  expectedName?: string,
): { skill: ParsedSkill } | { problem: string } {
  if (!/^---\r?\n/.test(text)) {
    return { problem: "SKILL.md must start with YAML frontmatter delimited by ---" };
  }

  let extracted: { attrs: Record<string, unknown>; body: string };
  try {
    extracted = extractFrontMatter(text) as { attrs: Record<string, unknown>; body: string };
  } catch (error) {
    return { problem: `frontmatter is not valid YAML: ${(error as Error).message}` };
  }

  const parsed = FrontmatterSchema.safeParse(extracted.attrs);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    return { problem: detail };
  }

  if (expectedName && parsed.data.name !== expectedName) {
    return {
      problem: `name "${parsed.data.name}" must match the directory name "${expectedName}"`,
    };
  }

  const body = extracted.body.trim();
  if (body === "") return { problem: "SKILL.md has no instructions below the frontmatter" };

  return {
    skill: {
      meta: {
        name: parsed.data.name,
        description: parsed.data.description,
        argumentHint: parsed.data["argument-hint"],
        disableModelInvocation: parsed.data["disable-model-invocation"],
        userInvocable: parsed.data["user-invocable"],
        allowedTools: parsed.data["allowed-tools"],
        metadata: parsed.data.metadata,
      },
      body,
    },
  };
}

/** Render a SKILL.md from its parts — used by `skill_create` and `/skill new`. */
export function renderSkill(input: {
  name: string;
  description: string;
  instructions: string;
  argumentHint?: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  allowedTools?: string[];
}): string {
  const lines = ["---", `name: ${input.name}`, `description: ${yamlScalar(input.description)}`];
  if (input.argumentHint) lines.push(`argument-hint: ${yamlScalar(input.argumentHint)}`);
  if (input.disableModelInvocation) lines.push("disable-model-invocation: true");
  if (input.userInvocable === false) lines.push("user-invocable: false");
  if (input.allowedTools?.length) {
    lines.push(`allowed-tools: [${input.allowedTools.join(", ")}]`);
  }
  lines.push("---", "", input.instructions.trim(), "");
  return lines.join("\n");
}

/** Quote a YAML scalar only when it needs it. */
function yamlScalar(value: string): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return /^[\w][\w .,'()\/-]*$/.test(oneLine) ? oneLine : JSON.stringify(oneLine);
}

/** The template `/skill new` scaffolds from (§13.3). */
export function skillTemplate(name: string): string {
  return renderSkill({
    name,
    description: `What ${name} does and when to use it — this line is what the model sees.`,
    argumentHint: "[topic]",
    instructions: `# ${name}

Describe the procedure step by step. Be concrete: name the tools to use, the
order to use them in, and what "done" looks like.

## Steps

1. First step.
2. Second step.

## Output

Describe the shape of the result.`,
  });
}
