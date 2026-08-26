# Agent profile format

A profile is a named configuration of the agent: its system prompt, its model,
which tools and skills it can reach, and how permissive it is. Switching
profiles switches all of that at once.

```
~/.cobble/agents/coding/
  agent.yml
  prompt.md
```

Five profiles ship and are copied into `~/.cobble/agents/` on first run, where
you can edit them: **general**, **coding**, **research**, **office**, **home**.
The directory is watched, so an edit reaches the running app.

## `agent.yml`

```yaml
name: coding
description: Software engineering assistant
icon: code
color: "#2F9E62"
model:
  provider: anthropic
  model: claude-sonnet-5
reasoning: high
prompt: prompt.md
tools:
  - shell
  - fetch
  - "mcp__*"
skills: ["*"]
mcp: ["*"]
agentsMd: true
```

| Key              | Type                             | Default     | Meaning                                                        |
| ---------------- | -------------------------------- | ----------- | -------------------------------------------------------------- |
| `name`           | string, `^[a-z0-9][a-z0-9-]*$`   | —           | Required. Must match the directory name                        |
| `description`    | string                           | `""`        | Shown in the profile switcher                                  |
| `icon`           | string                           | `sparkles`  | Icon name                                                      |
| `color`          | hex string                       | `#5E6AD2`   | The dot beside sessions using this profile                     |
| `model`          | `{provider, model}`              | —           | Required. Both fields                                          |
| `reasoning`      | `off \| low \| medium \| high`   | `medium`    | Mapped per provider to its own thinking dialect                |
| `prompt`         | string                           | `prompt.md` | Path relative to the profile directory, or literal prompt text |
| `tools`          | string[] of globs                | `[]`        | Tools **added on top of** the locked base set                  |
| `skills`         | string[] of globs                | `["*"]`     | Which skills this profile can reach                            |
| `mcp`            | string[] of globs                | `["*"]`     | Which `mcp.json` servers to connect                            |
| `agentsMd`       | boolean                          | `true`      | Read `AGENTS.md` files into the prompt                         |
| `permissionMode` | `ask \| acceptEdits \| readOnly` | inherited   | Force a mode for sessions on this profile                      |
| `extraRules`     | rule[]                           | `[]`        | Permission rules applied while this profile is active          |

**Unknown keys warn, they do not fail.** A profile written by a newer version of
Cobble still loads, with a note in the agents manager. A schema violation on a
_known_ key is an error and the profile is listed as invalid with its reason —
the others keep working.

## The locked base set

Every profile always has these tools, and no profile can remove them:

```
read  write  edit  ls  glob  grep  ask_user  skill
```

`tools:` only ever _adds_. `["shell", "fetch", "mcp__*"]` yields the base set
plus a shell, plus fetch, plus every MCP tool. The settings UI renders the base
set with a lock for this reason.

This is deliberate. A profile restricts behaviour with **permission rules**, not
by taking capabilities away — so a "research" profile still _can_ write a file
when you permit it, rather than failing in a way neither you nor the model can
resolve.

```yaml
# Read-only research, expressed correctly
extraRules:
  - { tool: write, action: deny }
  - { tool: edit, action: deny }
  - { tool: shell, specifier: "git *", action: allow }
  - { tool: shell, action: ask }
```

A rule is `{ tool, specifier?, action }`, where `action` is `allow`, `deny`, or
`ask`, and `specifier` is a glob matched against the tool's canonical specifier
(the resolved absolute path, the shell command line, the URL host).

Precedence is by **action, not by specificity**: among all matching rules, any
`deny` wins, then any `allow`, then any `ask`. If nothing matches, the
permission mode decides. So the example above allows `git *`, asks about every
other shell command, and refuses writes outright — and no ordering of the list
changes that. A `deny` cannot be overridden by adding a narrower `allow`.

## Globs

`tools`, `skills`, and `mcp` take flat-name globs where `*` matches any run of
characters:

```yaml
tools: ["mcp__github__*"] # one server's tools
skills: ["review-*", "release-notes"]
mcp: ["github", "postgres"]
```

Built-in skills are always included regardless of the `skills` list.

## `prompt.md`

The body of the system prompt. Cobble adds an environment block (working
directory, platform, date, model) and an `<available-skills>` block on every
step — do not write those yourself.

Write it as instructions to the agent, not a description of it:

```markdown
You are working in a software repository.

Read before you write. Match the surrounding code's conventions — its naming,
its comment density, its error handling — over your own preferences.

Prefer the smallest change that fully solves the problem. When a change needs a
decision the code cannot answer, ask rather than guess.

Report what you did plainly. If tests fail, say so with the output.
```

Setting `prompt:` to something that is not a readable file path makes the value
itself the prompt, which is convenient for a one-line profile.

## `AGENTS.md`

With `agentsMd: true` (the default), Cobble reads `AGENTS.md` files and appends
them to the system prompt: the global `~/.cobble/AGENTS.md` first, then each one
from the session's working directory upward, nearest last — so the most specific
file wins by being read last. The assembled block is capped at 40 000 characters
and truncated with a marker if it exceeds that.

Files are re-read every step behind a 5-second mtime cache, so editing
`AGENTS.md` changes the next step of a running session.

Use it for facts about a project that every profile should know; use a profile's
`prompt.md` for how a _kind of work_ should be done.

## Reasoning

`reasoning` maps to each provider's own dialect: Anthropic's adaptive thinking
with an effort level (or `budget_tokens` on older models), OpenAI's reasoning
effort, Gemini's thinking budget. `off` disables it where the model permits.
The catalogue records which dialect each model takes, so a profile does not have
to.

## Managing profiles

```
/agent list          every profile, with its model and any warnings
/agent use <name>    switch this session
/agent show <name>   the resolved profile: prompt, tools, skills, rules
```

`/agent show` is the one to reach for when a profile is not behaving: it prints
what actually resolved — the tool list after globs, the skills after filtering,
the rules in evaluation order — rather than what the YAML says.

Sessions record their profile, so an old session reopens with the configuration
it ran under.
