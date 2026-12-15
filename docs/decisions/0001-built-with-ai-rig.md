# 0001. lathe is built with ai-rig until it can build itself

- Status: accepted · 2026-12-14 · amended by ADR 0016: the handover moves to handover 2

## Context
lathe replaces ai-rig, its author's previous harness (see [prior art](../prior-art.md)). Writing it
by hand while ai-rig still works would waste the tool that already exists; writing it with ai-rig
leaves ai-rig's files in this repo, against the rule lathe is built on (ADR 0002).

## Decision
- lathe is built with ai-rig (its grill, spec, slice, build, review and deliver skills) until lathe
  can take one of its own issues through the whole cycle (ADR 0010). From then on lathe builds
  itself.
- ai-rig's files in this clone are **ai-rig's footprint, not lathe's**, and are temporary. None of
  them is versioned:
  - `.rig/` (config, local values, policy, work files);
  - `.claude/settings.local.json` and its backups (`.claude/*.bak-rig-*`);
  - `.worktreeinclude`;
  - their lines in `.git/info/exclude`.
- At the handover all of them are deleted, lines in `.git/info/exclude` included, and the repo is
  checked to carry nothing that lathe or ai-rig wrote.
- `lth` writes nothing in the repos it works on (ADR 0002).

## Consequences
- Until the handover, ai-rig's conventions apply here: `status/*` labels, branch names, work files.
- The handover is the last step of v0.1 and gets its own issue.
