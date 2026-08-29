/**
 * @module @cobble/core
 *
 * Paths, settings, credentials, sessions, permissions, built-in tools, ask,
 * slash commands, compaction, extensions, cron, and MCP — everything the agent
 * loop needs but must not know about directly (PLAN.md §7, §8).
 */

export { type Paths, type PathsConfig, pathsPlugin, resolvePaths } from "./src/paths.ts";

export {
  type DeepPartial,
  defaultSettings,
  mergeSettings,
  type PermissionRule,
  PermissionRuleSchema,
  readSettingsFile,
  type Settings,
  settingsPlugin,
  SettingsSchema,
  type SettingsService,
  writeJsonAtomic,
} from "./src/settings.ts";

export {
  createCredentials,
  credentialsPlugin,
  type CredentialsService,
  openCredentials,
} from "./src/credentials.ts";

export {
  chooseFolder,
  DialogUnavailable,
  type FolderCommand,
  type FolderDialogOptions,
  type FolderPicker,
  type FolderRequest,
  psQuote,
  quote,
} from "./src/dialog.ts";

// The platform seam (docs/architecture.md § Platform). Shared code calls a
// platform through one of these; `Exec` is what makes any of them testable
// from any machine.
export {
  type Exec,
  type ExecOptions,
  type ExecResult,
  present,
  spawn,
} from "./src/platform/exec.ts";
export { openUrl, openUrlCommand } from "./src/platform/open-url.ts";
export { linuxPicker, macosPicker, pickerFor, windowsPicker } from "./src/platform/folder/mod.ts";
export {
  directKill,
  type EnvLookup,
  type KillableChild,
  posixProcess,
  type ProcessDeps,
  processFor,
  type ProcessOps,
  windowsProcess,
} from "./src/platform/process/mod.ts";
export {
  dpapiBackend,
  type KeychainDeps,
  keychainFor,
  macosBackend,
  secretServiceBackend,
  SERVICE,
} from "./src/platform/keychain/mod.ts";

export {
  chooseBackend,
  fileBackend,
  type FileStore,
  type Index,
  jsonIndex,
  type SecretBackend,
} from "./src/keychain.ts";

export {
  type Attachment,
  deriveTitle,
  parseRecordLine,
  type RecordInput,
  type RecordType,
  serializeRecord,
  type SessionInfo,
  type SessionRecord,
} from "./src/sessions/records.ts";

export {
  estimateTokens,
  project,
  type Projection,
  resolvePath as resolveRecordPath,
} from "./src/sessions/projection.ts";

export {
  type CreateSessionOptions,
  expandHome,
  JsonlSessionStore,
  projectMessages,
  type ProviderSpend,
  type SessionStore,
} from "./src/sessions/store.ts";

export {
  createRecorder,
  describeError,
  type SessionsConfig,
  sessionsPlugin,
} from "./src/sessions/plugin.ts";

export {
  describeRule,
  evaluateMode,
  evaluateRules,
  generalizeSpecifier,
  globToRegExp,
  matchesGlob,
  type PermissionAction,
  type PermissionMode,
  ruleMatches,
} from "./src/permissions/rules.ts";

export {
  type PendingPermission,
  type PermissionDecision,
  type PermissionRequest,
  Permissions,
  type PermissionService,
  type PermissionServiceDeps,
} from "./src/permissions/service.ts";

export {
  isWithinCwd,
  permissionsPlugin,
  specifierFor,
  summarizeCall,
} from "./src/permissions/plugin.ts";

export {
  coreToolsPlugin,
  createEditTool,
  createReadTool,
  createWriteTool,
  fetchTool,
  globTool,
  grepTool,
  htmlToText,
  lsTool,
  numberLines,
  parseGitignore,
  ReadTracker,
  resolvePath,
  shellTool,
  unifiedDiff,
} from "./src/tools/mod.ts";

// ── M5: ask, commands, compaction, extensions, cron, MCP ────────────────────

export {
  askPlugin,
  Asks,
  type AskService,
  createAskTool,
  formatAnswers,
  type PendingAsk,
} from "./src/ask.ts";

export { extractFlags, isCommand, splitCommandLine, tokenize } from "./src/commands/parser.ts";

export {
  type CommandArg,
  type CommandInvocation,
  type CommandOutcome,
  Commands,
  type CommandService,
  type CommandSpec,
  type ParsedCommand,
} from "./src/commands/service.ts";

export { commandsPlugin, registerCommand, registerCommands } from "./src/commands/plugin.ts";

export {
  type BoundaryResult,
  chooseBoundary,
  Compactor,
  type CompactResult,
  SUMMARY_PROMPT,
} from "./src/compaction/compactor.ts";

export { compactionPlugin } from "./src/compaction/plugin.ts";

export {
  type ExtensionInfo,
  type Manifest,
  ManifestSchema,
  renderTemplate,
} from "./src/extensions/manifest.ts";

export {
  Extensions,
  type ExtensionService,
  validateExtensionCode,
} from "./src/extensions/loader.ts";

export {
  ALLOWED_IMPORTS,
  allowedImportsSentence,
  checkExtensionImports,
  extensionImports,
  isAllowedImport,
} from "./src/extensions/imports.ts";
export { createExtensionTools } from "./src/extensions/authoring-tools.ts";
export { type ExtensionsConfig, extensionsPlugin } from "./src/extensions/plugin.ts";

export {
  CATCH_UP_WINDOW_MS,
  type CronJob,
  type CronSchedule,
  type CronService,
  describeSchedule,
  isOneShot,
  type NewCronJob,
  nextFire,
  Scheduler,
  type SchedulerDeps,
  validateSchedule,
} from "./src/cron/scheduler.ts";

export { createCronTools } from "./src/cron/tools.ts";
export { CRON_MAX_STEPS, type CronConfig, cronPlugin } from "./src/cron/plugin.ts";

export {
  expandConfig,
  expandEnv,
  isHttpServer,
  type McpConfig,
  McpConfigSchema,
  readMcpConfig,
  type ServerConfig,
  ServerConfigSchema,
  writeMcpConfig,
} from "./src/mcp/config.ts";

export {
  McpConnection,
  type McpPrompt,
  type McpTool,
  type ServerStatus,
} from "./src/mcp/client.ts";

export { bridgePrompt, bridgeTool, mcpToolName, sanitizeSegment } from "./src/mcp/tools-bridge.ts";
export { awaitRedirect, McpTokenStore, openBrowser, pkce } from "./src/mcp/oauth.ts";
export {
  type McpConfigOverride,
  mcpPlugin,
  type McpServerInfo,
  type McpService,
} from "./src/mcp/plugin.ts";

export const NAME = "@cobble/core";
export const VERSION = "0.1.0";
