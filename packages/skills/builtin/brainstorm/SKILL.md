---
name: brainstorm
description: Generate and then narrow options for an open-ended question, in separate divergent and convergent passes
argument-hint: "[topic]"
---

# Brainstorm

Two passes, kept strictly apart. Mixing them is what makes brainstorming
collapse into the first plausible idea.

## 1. Diverge

Produce **at least eight** distinct options before judging any of them. Push
past the obvious: the first three will be conventional, and that is fine — keep
going. Vary the _kind_ of idea, not just the wording:

- the straightforward version
- the cheapest version
- the version that assumes a constraint is removable
- the version someone from an unrelated field would suggest
- the version that solves the problem by avoiding it

Write each as one line. Do not evaluate, rank, or hedge yet.

If the topic is under-specified in a way that would change the options, use
`ask_user` once, up front, with concrete choices — not after generating.

## 2. Converge

Now judge. For each option worth keeping, give:

- **What it costs** — effort, money, reversibility
- **What has to be true** for it to work
- **How you would know quickly** whether it does

Cut anything that is a restatement of another option. Aim to end with three to
five real candidates.

## 3. Recommend

Name one. Say why it beats the runner-up in a sentence, and name the single
thing most likely to make it the wrong call.

## Output

```
## Options
- …  (eight or more, one line each)

## Shortlist
### <option>
Costs · Assumptions · Cheapest test

## Recommendation
<one option, one sentence of why, one sentence of what would change it>
```
