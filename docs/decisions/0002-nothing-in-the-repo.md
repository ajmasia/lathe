# 0002. Nothing in the repo by default

- Status: accepted · 2026-12-14 · amended by ADR 0043 (what a project may choose to keep in its repo) · the settings folder amended by ADR 0044

## Context
ai-rig wrote into every repo it worked on: a `.rig/` folder, edits to `.gitignore`,
`.worktreeinclude`, local agent settings with absolute paths, backups. In a team repo each of those
is a file someone else has to explain or ignore, and uninstalling left most of them behind.

## Decision
- `lth` writes **nothing** in the repos it works on: no folder, no edit to `.gitignore` or
  `.git/info/exclude`, no agent settings.
- Per-repo configuration lives in `~/.config/lth/repos/<id>.yaml`; state and work files in
  `~/.local/state/lth/repos/<id>/`; worktrees outside the repo (ADR 0007).
- `<id>` comes from the normalised remote (`host/owner/repo`), with the root commit as fallback for a
  repo without a remote. Worktrees and clones of the same repo share it.
- Putting something inside a repo (a shareable config file without paths, or the project's wiki) may
  come later as an option chosen in setup. It is out of v0.1 and needs its own ADR.

## Consequences
- Uninstalling is deleting lathe's own directories; no repo needs cleaning.
- A repo whose remote changes gets a new `<id>`; `lth doctor` detects the orphaned state and offers
  to move it.
