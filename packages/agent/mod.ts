/**
 * @module @cobble/agent
 *
 * Named agent identities that scope model, prompt, tools, skills, MCP, and
 * permission policy. Profiles *add* to a locked base capability set and restrict
 * with rules — they never remove a base tool (PLAN.md §10).
 */

export {
  type InvalidProfile,
  parseProfile,
  type Profile,
  PROFILE_NAME_PATTERN,
  type ProfileInfo,
  type ProfileRule,
  ProfileSchema,
  renderProfile,
  templateProfile,
} from "./src/profile.ts";

export { Agents, type AgentService, builtinProfilesDir } from "./src/loader.ts";

export {
  assemblePrompt,
  BASE_TOOLS,
  environmentBlock,
  isBaseTool,
  nameMatches,
  type ResolvedProfile,
  resolveProfile,
  type ScopeInputs,
} from "./src/scope.ts";

export {
  AGENTS_MD_CAP,
  type AgentsMdResult,
  clearAgentsMdCache,
  discoveryChain,
  loadAgentsMd,
} from "./src/agents-md.ts";

export { type AgentsConfig, agentsPlugin } from "./src/plugin.ts";

export const NAME = "@cobble/agent";
export const VERSION = "0.1.0";
