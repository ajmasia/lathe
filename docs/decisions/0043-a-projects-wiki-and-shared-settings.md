# 0043. Where a project's wiki and shared settings live

- Status: accepted · 2026-12-31 · amends ADR 0002 · amends ADR 0042 · amended by ADR 0046 · amended by ADR 0049

## Context
ADR 0002 keeps everything out of the repos lathe works on, and ADR 0042 keeps the wiki outside them too. So what lathe
knows of a project stays on one person's machine: a colleague, or the same person on another machine, clones the code and
gets neither the settings nor the wiki (#339).

ADR 0002 was written against files that a tool leaves in a team's repo without being asked, and that still holds. What no
longer holds is its blanket form: some of what lathe keeps is the project's, not the user's, and the repo is where a
project keeps what its team shares. ADR 0002 left that for a record of its own, and this is it.

## Decision
- **Each project chooses where its wiki lives**, in setup: in the repo, at `docs/wiki/`; at a path outside it; or none.
  The folder's layout is the same in both places. Before a wiki goes into a public repo, setup says that anyone will read
  it and asks again.
- **With no choice made, nothing goes in the repo**, as ADR 0002 says. A project that chose a wiki outside, or none, gets
  no wiki and no settings file in it.
- **Three places:**

  | Where | What |
  |---|---|
  | Beside the wiki, wherever it is | `lathe.yaml`, the settings the team shares, naming the repo it is for: tracker, forge, `git.*`, `commands.*`, `worktree.setup`, `env.*`, `ui.paths`, `risk.tier2`, `language`, `pr.*`, the required checks, and ClickUp's list and statuses |
  | In the repo, only if chosen | The wiki with its `lathe.yaml`; and, when missing and on the user's yes, an `AGENTS.md` and a `CLAUDE.md` that only imports it. Nothing else |
  | On each machine, always | Approvals, permissions, launcher, notifications, compaction, models, this machine's limits, the wiki's path, the scanner's lists and every token; and the tasks' work files, state and event logs (ADR 0006) and their worktrees (ADR 0007) |

- **What goes in a repo goes through a pull request.** lathe commits it on a branch, never on the base, and the user
  approves it in the pull request's preview, which lists it. A task's note and pages are commits of its own branch, made
  before the review; closing the task then writes nothing more to the wiki. Outside the repo, pages are written after the
  close through their own preview, as ADR 0042 says.
- **Files already there are kept.** lathe never changes an `AGENTS.md` or a `CLAUDE.md` that a repo has.
- **Shared settings in the repo are read from its base branch**, never from the branch at work nor, in a stack, from the
  task branch it stands on: a branch cannot change its own review or the commands lathe runs for it. Which branch that is
  comes from the user's settings or from git, not from the file.
- **Shared commands wait for the user's yes.** They are code by others: one that comes from `lathe.yaml`, in the repo or
  outside it, runs only after the user has seen and accepted it on that machine, and again each time it changes. Until
  then, what needs it stops and says why.
- **The user's own value wins over the shared one**, except `risk.tier2`: the user's paths are added to the shared ones and
  take none away. A personal setting found in `lathe.yaml` is ignored, and lathe says so.

## Consequences
- With the wiki in the repo, a clone finds the wiki and the settings by itself; with it outside, once the user gives its
  path. Bringing an outside folder to other machines is the user's: lathe does not sync it.
- A change to the shared settings in the repo has no effect until it is merged, the pull request that first adds them
  included.
- Outside the repo there is no base branch and no pull request to guard `lathe.yaml`: whoever can write to the folder can
  change it. Commands still wait for the user's yes there.
- Uninstalling lathe still needs no repo cleaned: what a project chose to keep in its repo is the project's, plain
  Markdown and YAML that read without lathe.
- ADR 0042's rule that lathe leaves the agent's instruction files alone now has one exception, the `AGENTS.md` and
  `CLAUDE.md` offered when missing. The agent's memory stays untouched.
- This record only decides. Until the wiki's place (#341), the shared settings (#342) and the instructions (#343) are
  built, lathe keeps everything outside the repo, and the user's guides say so.
