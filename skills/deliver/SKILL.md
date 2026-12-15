---
name: lth-deliver
description: Takes a built lathe task to a pull request with green CI - pushes through the scanner, opens the pull request through the user's preview, follows CI and fixes what this change broke, and closes the task after the user merges. Never merges. Use when the user asks to deliver, ship, push or open the pull request of a built task.
---

# Deliver

A built task, judged and reviewed, taken to a pull request with green CI. The user merges; you never
do.

## 1. Push

`lth work push`. The scanner checks what would leave first.

- A finding stops it: take the text out, commit, and push again. Never add to the scanner's allow
  list yourself.
- Behind its base: tell the user; rebase only with their yes.
- A rewritten branch needs `--force`, and only with the user's yes.

## 2. The pull request

1. Write the description to a file outside the repo (a new temporary file, `mktemp`):
   `## Problem` with `Closes #<id>`, `## Solution`, `## Testing`, `## How to revert`. lathe writes
   the Risk section itself; any of yours stays above it. The title is
   `<type>(<scope>): <summary>`, at most 100 characters.
2. `lth pr create --title "<title>" --body-file <file>`.
   - The judge or the review refuse it: do what the hint says, back in the build skill.
   - Exit 3 with a `hash`: this is the preview. Show the user the exact title and description, the
     second review when it ran, the criteria the judge could not verify, and the review's decisions
     and declined findings. Their OK answers all of them.
   - After their OK: the same command with `--approve <hash>`. A changed text needs a new preview.

## 3. CI

`lth pr checks <id> --wait`.

- `green`: tell the user the pull request is ready for them.
- `failing`: read the failing job. Caused by this change: fix it with a test, commit, push, then
  judge and review again before you wait again. Not this change's (red on the base too, or a flaky
  job): tell the user.
- `missing` or `pending` at the timeout: tell the user what it waits for.
- Stop after three fixes that do not turn it green: hand it to the user.

## 4. After the merge

Only once the user says it is merged: write a closing summary to a temporary file (what was done, the
criteria, the review), then `lth work close <id> --summary-file <file>`. It previews it: show it, then
the same command with `--approve <hash>`.
Then `lth work done <id>` removes the task's worktree, if it has one.

## Rules

- Never merge, never push the base branch, never force-push without the user's yes.
- Never publish anything that did not go through its preview and the user's OK.
