/**
 * Slash command tokenizer (PLAN.md §8.2) — unix-style with subcommands.
 *
 * Handles quoting, `--flag`, `--flag=value`, `--flag value`, `--no-flag`, and
 * `--` to stop flag parsing. The subcommand walk lives in the service, which
 * knows the spec tree.
 */

export interface Tokenized {
  tokens: string[];
  flags: Record<string, string | boolean>;
}

/** Split a command line into tokens, honouring single and double quotes. */
export function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let started = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;

    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += input[++i];
        continue;
      }
      if (ch === quote) {
        quote = undefined;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started || current !== "") tokens.push(current);
      current = "";
      started = false;
      continue;
    }
    current += ch;
  }

  if (started || current !== "") tokens.push(current);
  return tokens;
}

/**
 * Separate flags from positional tokens.
 *
 * A `--flag` followed by a non-flag token takes it as a value *unless* the flag
 * is listed in `booleanFlags`, which the service fills from the spec.
 */
export function extractFlags(tokens: string[], booleanFlags: Set<string> = new Set()): Tokenized {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let noMoreFlags = false;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;

    if (noMoreFlags || !token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    if (token === "--") {
      noMoreFlags = true;
      continue;
    }

    const body = token.slice(2);
    const eq = body.indexOf("=");
    if (eq !== -1) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    if (body.startsWith("no-")) {
      flags[body.slice(3)] = false;
      continue;
    }

    const next = tokens[i + 1];
    if (!booleanFlags.has(body) && next !== undefined && !next.startsWith("--")) {
      flags[body] = next;
      i++;
      continue;
    }
    flags[body] = true;
  }

  return { tokens: positional, flags };
}

/** Is this input a slash command at all? */
export function isCommand(input: string): boolean {
  return input.startsWith("/") && input.length > 1 && !input.startsWith("//");
}

/** Strip the leading slash and split into the raw token list. */
export function splitCommandLine(input: string): string[] {
  return tokenize(input.replace(/^\//, "").trim());
}
