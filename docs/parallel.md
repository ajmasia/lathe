# Parallel work

How lathe runs more than one task: the sessions, tmux, the launchers, and the tools that make their own worktrees and
sessions (Orca, T3 Code, Herdr). `lth help` is the exact reference for every command named here, and
[Configuration](configuration.md) for every setting.

## Three ways to run work

lathe runs work in one of three ways ([ADR 0020](decisions/0020-run-work-in-three-ways.md)):

1. **One task**: one session builds it in the repo's main checkout, with no worktree. This is what happens when no
   other task is open.
2. **A split feature**: a feature too large for one pull request is written as a spec on its parent issue and sliced
   into child issues (`lth-split`). The children run one after another in the same session, each branch stacked on the
   one before with `lth work start <child> --after <parent-child>`, so their pull requests merge bottom to top; after a
   merge, lathe retargets the next one. `lth run <parent>` shows the plan, `lth run <parent> --next` the next child.
   Independent issues can be stacked the same way with `--after`.
3. **Tasks in parallel**: each task in its own worktree and its own agent session, at most `tasks.max` at once (three by
   default). Two open tasks that share an `area/*` label are flagged when the second starts, so you can stack it on the
   first (`--after`) or keep it apart (`--apart`).

## The orchestrating session and the task sessions

For the third way, one session runs in the repo's main checkout: the **orchestrating session**, started with
`/lth-orchestrate` or by asking for several tasks at once. It is the only session you talk to
([ADR 0017](decisions/0017-orchestrating-session-and-task-sessions.md),
[ADR 0018](decisions/0018-the-user-talks-only-to-the-orchestrating-session.md)):

- It grills each task with you and publishes the agreement, then starts the task with `lth work start <n> --worktree`
  (a branch, a worktree prepared with `worktree.setup`, and its own port when `worktree.port_base` is set) and opens its
  session with `lth work open <n>`.
- While tasks build, it builds nothing itself. It waits with `lth status --wait`, which returns when a task reaches a
  milestone or waits for you: built, blocked, a decision, a preview, something to publish, a pull request merged or
  closed, a session that ended without handing anything over.
- It brings you every question and preview, and takes your answer back with `lth work send <n>`.
- It does everything that publishes: the push, the pull request, CI, comments and the close. These commands refuse to
  run inside a task's worktree.

A **task session** runs in its task's worktree. It builds the task, runs the review and the judge, and ends at built
with a report sealed with its HEAD (`lth work report`). It never asks you anything: a doubt goes to its work file's
`## Decisions`, and what it wants published is left pending for the orchestrating session. It stays open until the
task closes, so a CI failure caused by its change, or your answer to one of its decisions, goes back to it with its
context. `lth status` shows every task at a glance: its state, worktree, pull request, CI and what it waits for.

## Launchers

`lth work open <n>` starts a task's session with a launcher: `session.launcher` in your settings
(`lth config --user set session.launcher <launcher>`), or `--launcher <launcher>` for one task.

| Launcher | What happens | When to use it |
|---|---|---|
| `tmux` | A new tmux window named `lth-<n>`, opened in the background in the task's worktree | You run lathe inside tmux and want to watch each task. The default inside tmux |
| `background` | A background agent session; it ends each time it hands something over, and `lth work send` opens it again, continuing its conversation. Its output goes to `session.log` in the task's folder | You do not need to watch the tasks. The default outside tmux |
| `print` | Nothing runs: lathe prints the command to start the session, for you to run in a terminal of your choice | Another terminal, or a machine without tmux |
| `subagent` | Nothing runs: lathe gives a brief, and the orchestrating session starts a background subagent with it | Small tasks; a subagent cannot start subagents of its own and runs on the session's model ([ADR 0019](decisions/0019-subagents-build-tasks-in-parallel.md)) |
| `external` | Nothing runs: lathe gives the text to start the session with in another tool | A task in a worktree another tool made (below); it is that task's launcher by default, and the only one it takes |

`session.launcher` takes `tmux`, `background`, `print` or `subagent`; `external` is given with `--launcher` or comes
from `lth work start --here`. Set to `tmux` outside tmux, lathe prints the command instead.

**Permissions.** No one answers a task session's permission prompts, so it runs in the permission mode
`session.permissions` sets (`auto` when unset), in a tmux window as in the background. A subagent runs with the
orchestrating session's own permissions. `lth doctor` names the launcher and the mode.

## Working in tmux

- **Start the orchestrating session inside tmux**: the windows open in that tmux session.
- **The focus stays where you are.** Each task's window opens detached, so you keep talking to the orchestrating
  session; move to a task's window with your tmux keys (`prefix` + `w` lists them, `prefix` + the window's number jumps
  to it) to watch it, and come back the same way. Answer only in the orchestrating session.
- **An idle window is woken.** When something is left for a task whose window has ended its turn, lathe types one line
  into that window's own pane, telling it to read its inbox with `lth resume <n>`; never the message itself
  ([ADR 0035](decisions/0035-an-idle-window-session-is-prompted.md)).
- **A closed window** leaves the task as it was: a message waits in its inbox, and `lth status --wait` says how to open
  it again (`lth work open <n>`).
- **Closing a task.** After the merge, `lth work close <n>` closes the issue, then `lth work done <n>` closes the task's
  window, waits up to 10 seconds for its session to end, and removes the worktree. What still runs there is listed and
  kept; `--stop` stops the task's own session and what it started, with your OK
  ([ADR 0028](decisions/0028-work-done-ends-the-tasks-own-window-session.md)).

## Notifications

When `lth status --wait` returns with something that waits for you, lathe raises a system notification naming the
task and its window or session: `notify-send` on Linux, `osascript` on macOS. `notify.command` in your settings runs
your own command instead (run without a shell), and `none` turns notifications off. A notification that fails is a
warning, never an error.

A session in a tmux window is also told of when it stops
([ADR 0048](decisions/0048-a-permission-prompt-in-a-window-is-a-wait.md)):

- **At a permission prompt**, some seven seconds after it appears. The notification names the task and its window;
  what the prompt asks is in `lth status`, since it may hold paths or commands. You answer it in that window: lathe never
  allows or denies anything. The wait ends once you have answered.
- **When its window has done nothing for 20 minutes**, whatever the cause, unless its task already waits for you or the
  session waits for a message. A window that is gone by then is said to be gone: `lth work open <n>` opens it again.

## Orca, T3 Code and Herdr

A tool that makes the worktrees and runs the agents itself keeps doing so; lathe keeps the task, its state, its gates
and its messages ([ADR 0036](decisions/0036-a-task-in-another-tools-worktree.md),
[ADR 0037](decisions/0037-a-session-lathe-did-not-open-is-told-by-the-hooks.md)):

1. Make the worktree in the tool, on a branch of its own.
2. Inside it, `lth work start <n> --here` takes that worktree and branch for the task as they are: no branch, switch or
   `worktree.setup` of lathe's. It refuses the base branch, a detached HEAD, the main checkout, and a branch or worktree
   another task holds. With `--after`, it warns when the branch does not hold the parent's commits.
3. Align the task in the orchestrating session, as for any task.
4. `lth work open <n>` gives the text to start the task's session with: paste it into the tool's agent. lathe opens
   nothing there.
5. The session builds and hands over through lathe, as any task session does. When something waits for it, lathe
   types nothing into the tool: the agent's hooks add a line to the next turn's context saying there are messages to
   read, and `lth status --wait` tells you when one has waited unread for 10 minutes, so any prompt in that session
   wakes it.
6. After the merge, `lth work done <n>` lets the task go: it removes no worktree, deletes no branch and stops nothing.
   Remove the worktree in the tool. `lth status` marks such a task `external`.

## Traps

- **A hook that asks for confirmation stops a task session.** In its own window it waits until you answer there,
  whatever its permission mode; lathe tells you (see [Notifications](#notifications)). In the background nobody can
  answer. Keep such plugins (ai-rig's git guard is one) out of the repos lathe works on; `lth doctor` warns when the
  ai-rig plugin is enabled.
- **Plugins load when a session starts.** To drop one from a task session, first let it end: a background session ends
  each time it hands something over, and a tmux one ends when you exit it in its window. `lth work open <n>` never ends
  one, so run it only then. With `background` it continues the session's conversation in the worktree; with `tmux` it
  starts a new conversation, so to keep the old one, open a window in the worktree yourself and continue the agent's
  last conversation there.
- **`lth work done` right after closing a window** may find the session still ending and keep the worktree: run it
  again a few seconds later.
