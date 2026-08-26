/**
 * Permission rule matching (PLAN.md §7.3).
 *
 * A rule matches on the tool name and, optionally, a glob over the tool's
 * *canonical specifier* — the shell command line, the resolved absolute path,
 * the URL host, or the full namespaced MCP tool name.
 */

import type { PermissionRule } from "../settings.ts";

export type PermissionAction = "allow" | "deny" | "ask";
export type PermissionMode = "ask" | "acceptEdits" | "readOnly";

/**
 * Translate a glob to a regular expression.
 *
 * `*` matches within a path segment, `**` crosses separators, `?` matches one
 * character. Everything else is literal.
 */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    // A trailing `/**` covers the directory itself as well as its contents, so
    // `~/docs/**` grants `~/docs` — otherwise "allow this folder" would not.
    if (ch === "/" && glob.slice(i) === "/**") {
      out += "(?:/.*)?";
      break;
    }
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        // `**/` should also match zero segments, so `~/a/**` covers `~/a`.
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

export function matchesGlob(glob: string, value: string): boolean {
  return globToRegExp(glob).test(value);
}

/** Does this rule apply to the call? */
export function ruleMatches(
  rule: PermissionRule,
  toolName: string,
  specifier: string | undefined,
): boolean {
  if (!matchesGlob(rule.tool, toolName)) return false;
  if (rule.specifier === undefined) return true;
  if (specifier === undefined) return false;
  return matchesGlob(rule.specifier, specifier);
}

/**
 * Evaluate rules in the plan's order: explicit `deny` wins, then explicit
 * `allow`, then explicit `ask`, then `undefined` for "fall through to the mode
 * defaults".
 */
export function evaluateRules(
  rules: readonly PermissionRule[],
  toolName: string,
  specifier: string | undefined,
): PermissionAction | undefined {
  const matching = rules.filter((rule) => ruleMatches(rule, toolName, specifier));
  if (matching.some((r) => r.action === "deny")) return "deny";
  if (matching.some((r) => r.action === "allow")) return "allow";
  if (matching.some((r) => r.action === "ask")) return "ask";
  return undefined;
}

export interface ModeContext {
  mode: PermissionMode;
  readOnly: boolean;
  /** True when the call's specifier resolves inside the session cwd. */
  withinCwd: boolean;
  /** Tools that write to the filesystem, for `acceptEdits`. */
  isEdit: boolean;
}

/** Mode defaults, applied only when no explicit rule matched (§7.3). */
export function evaluateMode(context: ModeContext): PermissionAction {
  // Read-only tools are auto-allowed in every mode.
  if (context.readOnly) return "allow";
  if (context.mode === "readOnly") return "deny";
  if (context.mode === "acceptEdits" && context.isEdit && context.withinCwd) return "allow";
  return "ask";
}

/**
 * Turn a one-off approval into a durable rule (`allow-always`).
 *
 * Shell commands generalise to their first token (`git push` → `git *`), paths
 * to their directory, hosts and MCP servers to their prefix. Anything else
 * becomes an exact-match rule.
 */
export function generalizeSpecifier(
  toolName: string,
  specifier: string | undefined,
): PermissionRule {
  if (toolName.startsWith("mcp__")) {
    const server = toolName.split("__")[1];
    return { tool: server ? `mcp__${server}__*` : toolName, action: "allow" };
  }
  if (specifier === undefined) return { tool: toolName, action: "allow" };

  if (toolName === "shell") {
    const first = specifier.trim().split(/\s+/)[0] ?? specifier;
    return { tool: toolName, specifier: `${first} *`, action: "allow" };
  }
  if (toolName === "fetch") {
    return { tool: toolName, specifier, action: "allow" };
  }
  // Path-shaped specifiers generalise to the containing directory.
  if (specifier.includes("/") || specifier.includes("\\")) {
    const separator = specifier.includes("/") ? "/" : "\\";
    const dir = specifier.slice(0, specifier.lastIndexOf(separator));
    if (dir) return { tool: toolName, specifier: `${dir}${separator}**`, action: "allow" };
  }
  return { tool: toolName, specifier, action: "allow" };
}

/** Human-readable caption for the "Always allow" button (§12.2). */
export function describeRule(rule: PermissionRule): string {
  return rule.specifier ? `always: ${rule.specifier}` : `always: ${rule.tool}`;
}
