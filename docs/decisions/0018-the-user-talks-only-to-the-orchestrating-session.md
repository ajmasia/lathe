# 0018. The user talks only to the orchestrating session

- Status: accepted · 2026-12-18 · amends ADR 0017 · its default launcher amended by ADR 0019 · a window session's wait amended by ADR 0035 · a session another tool runs amended by ADR 0036 · a permission prompt in its window amended by ADR 0048

## Context
ADR 0017 split a task between its own session and the orchestrating session, and gave the user two
places to talk to: the orchestrating session for approvals and decisions, and the task's window for
the grill. In use (#106) the user watched both and carried messages between them by hand: the grill
ended in a publication its session may not make, what the orchestrating session sent stayed unread
while nothing waited for it, and a built task reached the orchestrating session as one line, so it
read the task's files itself to deliver it. Working with subagents shows the shape the user expects:
one conversation, which knows what every task does.

## Decision
- **One place for the user.** The user talks only to the orchestrating session. A task's session
  never asks the user anything: every question, preview and block reaches the orchestrating session
  through lth, with its context, and the answer goes back through lth.
- **The grill runs in the orchestrating session**, before the task's session is opened: it is a
  conversation with the user and ends in a publication, both of which already happen there. A task's
  session starts from an aligned task and builds it.
- **A task's session runs with no one attached.** The background launcher is the default; tmux stays
  an option for watching a task, under the same rule. A background session ends each time it hands
  something over (its report, a decision, a block); `lth work send` opens it again continuing its own
  conversation in its worktree, so it keeps its context and nothing has to stay waiting. A session in
  tmux waits with `lth work wait`.
- **Permissions.** A background session cannot ask for a permission, so it runs with the permission
  mode the user sets in `session.permissions` (`auto` by default), which the agent's adapter turns
  into the agent's own option (ADR 0009). A session that cannot go on records a block.
- **The report is the hand-over.** At built, the task's report (still sealed with HEAD) carries what
  was done and a draft of the pull request's description, and `lth status --wait` returns it with
  the `built` wait: the orchestrating session decides how to go on without reading the task's files.

## Consequences
- ADR 0017's "the grill is the exception" is replaced; its publishing guard, its report sealed with
  HEAD and its notification stand.
- `lth work send` says a message was delivered only when a session is waiting for it or was opened
  again to read it.
- What a task's session wants published goes to its work file's `## Decisions` until it can hand a
  publication over itself (#119), as do the task's milestones in `lth status --wait`.
