# 0017. The orchestrating session and the task sessions

- Status: accepted · 2026-12-16 · amends ADR 0007 · where the user answers amended by ADR 0018 · a worktree another tool made amended by ADR 0036

## Context
ADR 0016 brings a minimal orchestrator into v0.1: one session starts tasks, each built in its own
session and worktree, and does everything that publishes. ADR 0007 already gives each task a worktree
and a launcher that opens an agent session in it, but leaves the orchestrator for later and says
nothing about which session does what. Without that split, the user does not know which session waits
for their OK, two sessions can publish the same task, and every task session holds the credentials to
push and comment.

## Decision
- **The orchestrating session** runs in the repo's main checkout. It starts tasks (`lth work start
  --worktree`, then `lth work open`), waits for their events through lth (never by reading another
  session's window), and does everything that publishes for every task: push, pull request, CI and
  its fixes handed back, comments, issue writes and closing. Tasks are still started by the user's
  word, one at a time, at most three open (ADR 0007's limit).
- **A task session** runs in its task's worktree, in its own window (or in the background). It
  aligns the task, builds it, and runs the judge and the review. It ends at `built` with a report in
  the task's folder, outside the repo: its HEAD, the evidence per criterion, the judge's verdict, the
  review's rounds and the open decisions. The report counts only while its HEAD is the branch's; the
  orchestrator refuses a stale one. The session stays open until the task closes, so a CI failure
  caused by the change, or an answer to one of its decisions, goes back to it with its context.
- **Where the user answers**: approvals (every preview and its hash) and the decisions a task
  records are answered in the orchestrating session, which takes each answer back to the task's
  session. The grill is the exception: it is a conversation about the task, so it happens in the
  task's window; the research it needs (reading the code, the wiki, the tracker) is done by a
  subagent apart, so the grill's context holds the conversation.
- **Publishing refuses from a task session**: `lth work push`, `lth pr create`, `lth comment`, the
  writes of `lth issue` and `lth work close` refuse to run inside a task's worktree, saying to run
  them from the orchestrating session, and work from the main checkout naming the task. This is a
  guard against mistakes, in the same spirit as ADR 0003: a task session still holds the user's
  credentials, and removing them from task sessions altogether is left for later (ADR 0016).
- **The notification**: when a task waits for the user (built, blocked, a decision, a preview), the
  orchestrating session raises a system notification naming the task and its window or session.

## Consequences
- ADR 0007's "the orchestrator comes later" is replaced by this minimal one; its worktrees, launcher
  and limit stand.
- A task's report becomes a contract between sessions, sealed with HEAD like the judge's verdict
  (ADR 0012): a commit after the report makes it stale.
- The deliver skill runs in the orchestrating session; the build skill stops at built and hands over.
- What is taken from moisesrj97/skills and what is left out is in the prior art.
