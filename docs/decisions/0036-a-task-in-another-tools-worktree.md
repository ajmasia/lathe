# 0036. A task in a worktree and a session another tool made

- Status: accepted · 2026-12-29 · amends ADR 0017, 0018 and 0020 · amended by ADR 0037

## Context
lathe makes each parallel task's worktree and opens its session: a tmux window, a background session, a subagent
(ADR 0017, 0018, 0020). Tools that run several coding agents at once (Orca, T3 Code, Herdr) do both themselves. From
one of them, `lth work start --worktree` made a second worktree and `lth work open` a session the tool did not see
(#260).

## Decision
The tool keeps the worktree and the session; lathe keeps the task, its state, its gates and its messages. Such a task
is **external**.

- **lathe takes the worktree as it is** (amends ADR 0017). `lth work start <id> --here`, run inside it, records its
  folder and its branch, whatever the branch is called, and changes nothing there: no branch, no switch, no
  `worktree.setup`, which is the tool's to do. It refuses the base branch, a detached HEAD, a branch of another
  task, a worktree lathe has recorded for another task (a done one too, until its `lth work done`), one lathe made, and
  the main checkout, which is the orchestrating session's. Stacked with `--after`, it warns when the branch does not
  hold the parent's commits: the tool cut it. The task counts for `tasks.max` and gets its port like any other.
- **lathe opens nothing there** (amends ADR 0020). The launcher `external` gives the text to start the session with,
  the same one lathe's own sessions start with, and records the opening. It is an external task's launcher when none is
  named, and the only one it takes: any other would put a second session in the same checkout.
- **The session is the tool's to watch and to end** (amends ADR 0018). It still asks the user nothing and hands over
  through lathe. `lth status` marks the task `external`.
- **`lth work done` lets go of it.** It removes no worktree, deletes no branch and stops nothing, even with `--stop`,
  and says to remove the worktree in the tool. Work not committed there does not stop it, as nothing is lost.
  `lth work drop` does the same. Nor does closing another task remove a worktree an external one holds.

## Consequences
- ADR 0017's publishing guard and sealed report hold in an external worktree: it is a task's worktree like any other.
- An external worktree that is gone is not replaced in silence: the task starts again with `--here` in the tool's new
  one, on the same branch, or with `--worktree` in one of lathe's, and is external no more.
- What `lth env up` started there is the user's to take down first: `lth work done` says so.
- `lth work send` reaches an external session only through `lth work wait` or `lth resume`. Telling it through the
  agent's hooks, and when an opening takes the place of another, come next (#260).
