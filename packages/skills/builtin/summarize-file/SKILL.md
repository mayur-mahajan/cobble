---
name: summarize-file
description: Read a file and summarise what it does, its structure, and anything surprising in it
argument-hint: "[path]"
allowed-tools: [read, ls, glob, grep]
---

# Summarize a file

## 1. Read it

Read the whole file. For a long one, read it in windows with `read`'s `offset`
and `limit` rather than skimming the first screen — the surprising part is
rarely at the top.

If the path is a directory, `ls` it and ask which file, or summarise the entry
point if there is an obvious one.

## 2. Place it

Work out how the file is used before describing it. `grep` for its exported
names to see who calls them. A file's purpose is what its callers need from it,
which is often narrower than what it contains.

## 3. Summarise

Report, in this order:

- **Purpose** — one sentence. What breaks if this file is deleted.
- **Shape** — the main exports, types, or sections, and how they relate.
- **Dependencies** — what it needs, and anything it needs that looks avoidable.
- **Surprises** — anything a reader would not predict from the file's name:
  workarounds, non-obvious ordering requirements, dead code, TODOs that matter.

Quote line numbers as `path:line` so they can be clicked.

## Output

Prose, not bullets, for Purpose. Bullets for the rest. Keep it under 200 words
unless the file genuinely warrants more; say so if you go over.
