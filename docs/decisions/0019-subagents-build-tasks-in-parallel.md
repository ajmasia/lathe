# 0019. Subagents build tasks in parallel

- Status: accepted · 2026-12-18 · amends ADR 0018 · its tasks in parallel superseded by ADR 0020 · its `--stop` amended by ADR 0028

## Context
ADR 0018 made a task's session run with no one attached, by default in the background, and kept the
user talking only to the orchestrating session. In use (#119) a background session was hard to follow:
it stopped to ask what no one could answer (#121), read messages late or not at all, and the
orchestrating session learned what it did only from its event log or its final report. Building #108
and #121 in parallel as subagents of the orchestrating session, each in its own worktree, worked
better: each handed back one clear status with its summary, was continued with a message keeping its
context, and the orchestrating session always knew whether it still ran. One subagent left a test run
going after it ended, which nothing recorded or stopped.

## Decision
- **One task alone** is built in the orchestrating session itself, in the main checkout, without a
  worktree: there is nothing to isolate it from.
- **Tasks in parallel** are each built by a subagent of the orchestrating session, in the task's own
  worktree, in the background. `lth work open <id> --launcher subagent`, the default launcher, starts
  nothing: it gives the brief the agent's adapter writes (ADR 0009) and records the opening; the
  orchestrating session starts the subagent with it, as only the agent's own session can. The
  subagent never asks the user anything; it hands back a status (built, a decision, blocked) with a
  short summary, and is continued with a message for an answer, a rebase or a stale report.
- **lathe's state stays the source of truth**: the work file, the report sealed with HEAD, the
  decisions and the rounds. The orchestrating session checks every hand-back against `lth` before
  acting on it. lathe cannot tell whether a subagent still runs, as it lives only in the orchestrating
  session: `lth status` shows each task's launcher, and a task whose subagent was lost with its session
  is opened again from its state.
- **Nothing outlives a task, and nothing of the user's is stopped.** The brief tells the subagent to
  leave no process of its own running. `lth work done` lists what still runs inside a task's worktree,
  whatever launcher opened it, and keeps the worktree while anything does; `--stop` stops only what the
  agent's session running it started there, which a subagent's leftovers carry even once orphaned.
  Anything else (the user's shell, a tmux server, an editor) only the user stops.
- The background and tmux launchers stay, for a task that must outlive the orchestrating session or
  that the user wants to watch; ADR 0018's rules hold for them.

## Consequences
- ADR 0018's default launcher (background) is replaced; its one place for the user, its report as the
  hand-over and its permission mode for background and tmux sessions stand.
- The orchestrating session's context grows with each subagent's hand-backs, not with their work.
- A subagent ends with the orchestrating session; its task is resumed from lathe's state.
- lathe's refusal to publish from a task session (ADR 0017) goes by the folder a command runs in. A
  subagent's own folder is the main checkout, so that refusal holds only while it runs its commands in
  the task's worktree, as its brief says. Like ADR 0017's guard, it is against mistakes (ADR 0003), not
  a boundary: the orchestrating session itself, and anything it starts, runs with the user's
  credentials.
