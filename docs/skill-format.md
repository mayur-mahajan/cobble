# Skill format

A skill is a procedure written in Markdown. It is how you teach the agent to do
something the same way every time — a review checklist, a release process, the
particular way your team writes commit messages — without writing any code.

Cobble implements the Agent Skills standard: a directory containing `SKILL.md`
plus whatever supporting files the procedure needs.

```
~/.cobble/skills/release-notes/
  SKILL.md
  template.md
  examples/good-release.md
```

Skills are discovered from three places, in increasing precedence:

| Source    | Location                        |
| --------- | ------------------------------- |
| `builtin` | shipped with Cobble             |
| `user`    | `~/.cobble/skills/`             |
| `project` | `<session cwd>/.cobble/skills/` |

The directory is watched: saving `SKILL.md` in an editor updates the running app
and its slash command, with no reload.

## SKILL.md

```markdown
---
name: release-notes
description: Draft release notes from the commits since the last tag
argument-hint: "[tag]"
allowed-tools: [read, ls, glob, grep, shell]
---

# Release notes

## 1. Find the range

...
```

### Frontmatter

| Key                        | Type                           | Default | Meaning                                                                       |
| -------------------------- | ------------------------------ | ------- | ----------------------------------------------------------------------------- |
| `name`                     | string, `^[a-z0-9][a-z0-9-]*$` | —       | Required. Must match the directory name                                       |
| `description`              | string, 1–1024 chars           | —       | Required. **This is what the model reads to decide whether to use the skill** |
| `argument-hint`            | string                         | —       | Shown in the slash popup: `/release-notes [tag]`                              |
| `disable-model-invocation` | boolean                        | `false` | `true` ⇒ only a person may run it, via `/name`                                |
| `user-invocable`           | boolean                        | `true`  | `false` ⇒ no slash command; the model may still invoke it                     |
| `allowed-tools`            | string[]                       | —       | Turn-scoped allowlist while the skill is active                               |
| `metadata`                 | mapping                        | `{}`    | Free-form; ignored by Cobble, available to your own tooling                   |

Everything after the frontmatter is the body: the instructions the model
receives verbatim.

An invalid `SKILL.md` is **reported, not thrown**. It shows up in the skills
rail with its problem, and every other skill keeps working. One bad file cannot
take the list down.

## Writing the description

The description is the only thing the model sees before choosing a skill — every
skill's name and description go into an `<available-skills>` block on each step,
and the bodies do not. A description that says what the skill _is_ competes
badly with one that says when to _use_ it.

```yaml
# Weak — describes the artefact
description: Release notes helper

# Strong — describes the trigger and the outcome
description: Draft release notes from the commits since the last tag, grouped by
  type, with breaking changes called out first
```

Aim for one sentence naming the situation and the result.

## Writing the body

The body is a prompt, not documentation. Some things that hold up in practice:

- **Number the steps.** The model follows an ordered list far more reliably than
  prose describing the same order.
- **Say what to do with the output**, explicitly — format, length, ordering. The
  built-in `summarize-file` skill ends with an "Output" section for exactly this
  reason.
- **Name the tools you expect to be used** (`grep` for the callers, `read` in
  windows). It removes a decision.
- **Reference supporting files by relative path.** The skill tool tells the model
  the skill's absolute directory, so `template.md` is reachable with `read`.
- **State the failure case.** What should happen if the path is a directory, if
  the tag does not exist, if there is nothing to summarise.

## `allowed-tools`

While a skill is active, `allowed-tools` restricts the turn to exactly that list
— `ask_user` and `skill` are always permitted regardless. Anything outside it is
denied with a reason the model can read and work around.

The restriction is **turn-scoped**: it lifts when the turn ends, so it never
leaks into the next message. Two skills active in one turn _intersect_ — the
model may use only what both permit.

Use it to make a skill safe rather than to make it convenient. A summarisation
skill with `[read, ls, glob, grep]` cannot write a file even if the model
decides that would be helpful.

## Invocation

**By a person:** type `/release-notes v1.2.0`. The skill's body becomes a user
turn.

**By the model:** it calls the `skill` tool with the name. It sees the
`<available-skills>` block on every step, so a skill is always in reach without
being in the context.

Either way, the model receives the body plus the skill's absolute directory, and
reads supporting files with the tools it already has. Nothing is preloaded — a
skill with a 200-page reference costs nothing until the reference is read.

## Managing skills

```
/skill list          every skill, with its source and any problems
/skill show <name>   the frontmatter and body
/skill new <name>    scaffold a directory in ~/.cobble/skills/
```

The model can also write skills itself, with your approval — it is how "do it
that way from now on" becomes durable.

## Worked example

```markdown
---
name: commit-message
description: Write a commit message for the staged changes, matching this repo's
  existing style
allowed-tools: [shell, read, grep]
---

# Commit message

## 1. Read the change

`git diff --staged`. If nothing is staged, say so and stop — do not stage
anything.

## 2. Match the local style

`git log -20 --format=%s`. Note whether subjects use a prefix (`feat:`), the
imperative mood, and their typical length. Match what is there, even if it is
not what you would choose.

## 3. Write it

- Subject: one line, imperative, under 72 characters, no trailing period.
- Body: only if the change is not self-explanatory. Explain _why_, not what —
  the diff already says what.
- No "Generated by" trailers.

Print the message in a fenced block. Do not run `git commit`.
```

Note what this does: it reads the local conventions instead of imposing one, and
it stops short of the irreversible action. Both are the kind of judgement worth
encoding once.
