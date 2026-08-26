/**
 * @module @cobble/skills
 *
 * Agent Skills: SKILL.md packages the model or the person can invoke, and that
 * the agent can author for itself (PLAN.md §9).
 */

export {
  type Frontmatter,
  FrontmatterSchema,
  type ParsedSkill,
  parseSkill,
  renderSkill,
  SKILL_NAME_PATTERN,
  type SkillMeta,
  type SkillProblem,
  type SkillSource,
  skillTemplate,
} from "./src/format.ts";

export {
  availableSkillsBlock,
  MAX_LISTED_SKILLS,
  type SkillDirs,
  type SkillEntry,
  Skills,
  type SkillService,
} from "./src/loader.ts";

export { ALWAYS_ALLOWED, createSkillTool, skillPromptParts, SkillScope } from "./src/invoke.ts";

export {
  type AuthoringDeps,
  createSkillAuthoringTools,
  type SkillPermissionPort,
} from "./src/authoring.ts";

export { builtinSkillsDir, type SkillsConfig, skillsPlugin } from "./src/plugin.ts";

export const NAME = "@cobble/skills";
export const VERSION = "0.1.0";
