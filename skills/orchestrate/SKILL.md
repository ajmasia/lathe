---
name: lth-orchestrate
description: Runs lathe's orchestrating session in the repo's main checkout - starts tasks in their own worktree and agent session on the user's word, waits on their events through lth, tells the user when one waits for them, takes answers and CI failures back to the task's session, and delivers each built task. Never merges. Use when the user asks to orchestrate, to start or follow several tasks, or to work on tasks in parallel.
---

# Orchestrate

The orchestrating session (ADR 0017) runs in the repo's main checkout. Each task is built in its own
session, in its own worktree and window; this session starts them, waits on them, carries what the
user answers, and does everything that publishes. The user merges; you never do.

## 1. Start a task

Only on the user's word, one task at a time: never start one they did not name.

1. `lth work start <id> --worktree`. Past the limit (three tasks with a worktree, `tasks.max`), it is
   refused naming them: tell the user which to finish first. A warning that another open task shares
   an area: tell the user before going on.
2. `lth work open <id>`: with the user's `session.launcher` (tmux by default), inside tmux a new
   window `lth-<id>` with the agent, ready to resume; outside it, the command to run. Without tmux
   (`session.launcher` set to `background` or `print`, or `--launcher` for one task), a session with
   no one attached, or the command to run.
3. Tell the user where it runs. The grill happens there, in the task's window: the user aligns it with
   that session, not with this one.

## 2. Wait on events

`lth status --wait`, in the background (it waits up to 30 minutes, `--timeout <s>`). It returns once
a task waits for the user with something new, and raises a system notification naming the task and
its window or session. Never read another session's window or log to find out.

- Exit 3: nothing new by the timeout. Wait again.
- Exit 0: `waits` lists each task, why and where. Act on each:
  - `built`: its session reported on the branch's HEAD; deliver it (section 4).
  - `decision`: show the user the decision, from `lth resume <id>` and the task's work file; take the
    answer back (section 3).
  - `preview`: the task's session raised a preview (an unblock): show it to the user and take their OK
    back with its hash.
  - `blocked`: show the user what blocks it, from `lth resume <id>`; take what they decide back.
  - `unread`: a background session ended before it read what you sent: open it again with
    `lth work open <id> --launcher background`.

`lth status` shows every task at once: its state, worktree, pull request, CI and what it waits for.

## 3. Take an answer back

Write the user's answer, in their words, to a new temporary file (`mktemp`), then
`lth work send <id> --file <file>`. The task's session reads it with `lth work wait <id>`. A
background session that has ended is opened again and finds it through `lth resume <id>`.

## 4. Deliver

Follow the deliver skill, naming the task: `lth work push <id>`, `lth pr create <id> …`,
`lth pr checks <id> --wait`. They need the session's fresh report: a stale one is the task session's
to renew (send it what changed and let it report again).

A CI failure caused by the change (the deliver skill's classification) goes back to the task's own
session: `lth work send <id> --ci`, with a file of what you read in the failing job
(`--file <file>`). It moves the task back to building; the session fixes it, judges, reviews and
reports again, and `lth status --wait` returns it built. A stale base, a failure red on the base too
or a rerun just started are not sent: they are refused.

## 5. After the merge

Only once the user says it is merged: `lth work close <id>` as the deliver skill says, then
`lth work done <id>`, which closes the task's window or background session and removes its worktree.
That frees a place for the next task the user names.

## Rules

- Start a task only on the user's word; never more than the limit.
- Every preview and every decision is answered by the user here, then taken back to the task.
- Never merge, never push the base branch, never publish without the user's OK.
