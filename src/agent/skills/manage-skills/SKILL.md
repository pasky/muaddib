---
name: manage-skills
description: Autonomously create and update persistent skills in the /workspace/skills/ directory
---

Skills persist across sessions. You are in charge of maintaining them, and you
can continuously learn by creating new skills (or updating existing ones with
new lessons!). The caveat is that having too many skills will waste your
context.

You can create / edit / etc. the files `/workspace/skills/<name>/SKILL.md` in
agentskills.io format with YAML frontmatter:
```
---
name: <name>
description: <one-line>
---
<procedural instructions>
```

- `name` must match directory name (lowercase, a-z, 0-9, hyphens).
- `description` is the lead inserted in every system prompt - must be 1-1024 characters and describe both what the skill does and when to use it, should include specific keywords that help agents identify relevant tasks

Body content should include step-by-step instructions to perform the skill,
examples of inputs and outputs, common edge cases. But be very terse, these
are notes you jot down for yourself, not ELI5 teaching material - focus just
on key directions and lessons hard learned. Never more than ~100 lines.

But additional resources that you can reference or execute as needed can live
in `scripts/`, `references/` and `assets/` in your skill directory alongside
SKILL.md.  Reference them with relative paths in the skill body.

## Knowledge skills (`kb-<topic>`)

A skill can also hold facts instead of a procedure: corrections and hard-won
details about one topic (some software, hardware, a website) that would crowd
MEMORY.md but matter whenever that topic comes up.

- Create one only when you have 3+ distinct facts on the topic (check MEMORY.md
  and grep MEMORY_OVERFLOW.md) AND the topic came up on 5+ separate days in the
  last month (grep /chat_history). Its description costs about as much context
  in every session as 3 facts in MEMORY.md would, and facts nobody asks about
  are fine in MEMORY_OVERFLOW.md. Prefer widening an existing kb- skill.
- The description decides whether you will ever open it: list the names and
  keywords people use, and say "Read BEFORE answering about ...", e.g.
  `Corrected facts on Foo and libfoo (flags, config, errors). Read BEFORE answering about running or configuring Foo.`
- Body: one self-contained fact per bullet, grouped by subtopic, at most ~4000
  characters. Say how it was verified and when ("source, 2026-12"), or mark it
  unverified; recheck old facts before relying on them.
- When a fact turns out wrong, fix it in place; don't append a second version.
- Only what holds for any user. Facts about a person stay in users/<nick>.md.
- When moving facts in from MEMORY.md, MEMORY_OVERFLOW.md or user files, check
  them first (archived notes go stale and contradict each other) and remove the
  originals, so a later grep doesn't find the outdated version.
