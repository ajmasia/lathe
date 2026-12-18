---
name: lth-orchestrate
description: Runs lathe's orchestrating session in the repo's main checkout, the only session the user talks to - aligns each task with the user (the grill), starts it in its own worktree and background agent session on the user's word, waits on its events through lth, brings the user every question and preview, takes answers and CI failures back to the task's session, and delivers each built task from its summary. Never merges. Use when the user asks to orchestrate, to start or follow several tasks, or to work on tasks in parallel.
---

# Orchestrate

The orchestrating session (ADR 0017, ADR 0018) runs in the repo's main checkout, and it is the only
session the user talks to. Each task is built in its own session, in its own worktree, with no one
attached; that session never asks the user anything. This session aligns each task with the user,
starts it, waits on it, brings the user every question and preview, carries their answers back, and
does everything that publishes. The user merges; you never do.

## 1. Start a task

Only on the user's word, one task at a time: never start one they did not name.

1. `lth work start <id> --worktree`. Past the limit (three tasks with a worktree, `tasks.max`), it is
   refused naming them: tell the user which to finish first. A warning that another open task shares
   an area: tell the user before going on.
2. Align it here, with the grill skill: its round of questions, the agreement published from this
   session, the light pass and `lth work move <id> aligned`. The task's session starts from an aligned
   task.
3. `lth work open <id>`: with the user's `session.launcher` (background by default), a session with
   no one attached, run with the permission mode of `session.permissions` (`lth doctor` says which).
   With tmux, a window `lth-<id>` the user can watch; the same rule holds there.
4. Tell the user the task is building, and that everything it needs comes through here.

## 2. Wait on events

`lth status --wait`, in the background (it waits up to 30 minutes, `--timeout <s>`). It returns once
a task has something new: a milestone, or something that waits for the user, and only the latter
raises a system notification naming the task and its window or session. Never read another session's
window or log to find out, and never send the user to it (but for the log of a `stalled` task): what
a task needs, the user answers here.

- Exit 3: nothing new by the timeout. Wait again.
- Exit 0: `progress` lists each task's new milestones (aligned, building, a judge or review round
  and what it found, blocked, built): sum them up for the user in a line per task, then wait again.
  `waits` lists each task that waits for the user, why and where. Act on each:
  - `built`: its session reported on the branch's HEAD, and `report` holds what it handed over: what
    was done (`summary`), the pull request's draft (`pullRequest`, its title on the first line) and
    the open decisions. Tell the user what was done, then deliver it from that draft (section 4).
  - `decision`: show the user the decision, from `lth resume <id>` and the task's work file; take the
    answer back (section 3).
  - `preview` with a `publication`: a comment or an issue the task's session wants published, already
    through the scanner. `lth work publish <id> <n>` previews it from here (the scanner and the
    second review again): show the user where it goes (a comment's issue, the tracker and repo), its
    exact `text` (and an issue's title and labels, who it notifies, the second review), then on their OK `lth work publish <id> <n> --approve <hash>`; if
    they turn it down, their reason in a temporary file and
    `lth work publish <id> <n> --reject --file <file>`. Either way the result goes back to the session.
  - `preview` without one: the task's session raised a preview (an unblock): show it to the user and
    take their OK back with its hash.
  - `blocked`: show the user what blocks it, from `lth resume <id>`; take what they decide back.
  - `unread`: a background session ended before it read what you sent: open it again with
    `lth work open <id> --launcher background`.
  - `stalled`: its background session ended with nothing handed over (no fresh report, block,
    decision or preview). Tell the user, with the log its `detail` names, and ask how to go on; take
    what they decide back with `lth work send <id>` (section 3), which opens the session again
    continuing its conversation.

`lth status` shows every task at once: its state, worktree, pull request, CI and what it waits for.

## 3. Take an answer back

Write the user's answer, in their words, to a new temporary file (`mktemp`), then
`lth work send <id> --file <file>`. `delivered: true` means a session reads it now: one waiting in
`lth work wait <id>`, or a background session that had ended, opened again continuing its
conversation. `delivered: false` means it was left in the task's inbox, and `detail` says why (its
session is still at work, or its window is gone); its session reads it with `lth resume <id>`, and
`lth status --wait` says so if a background session ends without reading it.

## 4. Deliver

Follow the deliver skill, naming the task: `lth work push <id>`, `lth pr create <id> …`,
`lth pr checks <id> --wait`. Write the pull request from the report's draft (`lth work report <id>`
reads it again from here); never read the task's files to rebuild it. They need the session's fresh
report: a stale one is the task session's to renew (send it what changed and let it report again).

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
- The user talks only to this session: the grill, every preview and every decision happen here, and
  each answer is taken back to the task.
- Never merge, never push the base branch, never publish without the user's OK.
