# 0046. A wiki others may read is shown before its push

- Status: accepted · 2026-12-31 · amends ADR 0043

## Context
ADR 0043 has the user approve a wiki kept in the repo on its pull request's preview. But the branch is pushed before that
preview, and in a public repo a pushed branch is already published. A task's note holds its decisions and its evidence,
and the scanner finds secrets and known names, not a customer the user mentioned or a plan not announced yet. A comment
with the same text would have had a preview and a second review first.

## Decision
- **In a repo that is not private, or whose readers the forge does not say, nothing of the wiki leaves the machine before
  the user has seen it.** `lth work push` answers first with a preview, as every publication does: each text of the wiki
  it would publish, whole, and what the second review says of them, or that it did not run. It pushes only with
  `--approve <hash>`, and a text changed since asks again.
- **Every unpushed commit counts**, not only the branch's last text. One committed and then changed or taken out is in the
  history a push carries, so it is shown too, marked `superseded`. Keeping it out means rewriting the commits.
- **What an approved push carried is not asked again**, a rebase of it included. With no change in the wiki, or in a
  private repo, a push goes as before.
- **The approval policy (ADR 0023) does not relax it.**
- The pull request's preview still lists the wiki's files (ADR 0043).

## Consequences
- In a public repo a task that writes to the wiki has one more stop for the user, before its pull request.
- When git cannot say what a push carries, nothing is pushed.
- A `git push` by hand does not go through it: lathe does not read shell commands for this, and what such a push carried
  counts as published.
