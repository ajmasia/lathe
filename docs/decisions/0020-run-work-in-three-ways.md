# 0020. Three ways to run work: one task, a split feature, tasks in parallel

- Status: accepted · 2026-12-18 · supersedes ADR 0019's tasks in parallel · its launchers amended by ADR 0036

## Context
ADR 0019 made subagents of the orchestrating session build whole tasks in parallel. It worked for small
tasks (#108, #121, #130, #133), but it is a different model from rig's, which lathe comes from, and from
the reference harnesses (docs/prior-art.md): there a task is built in one session, and subagents do only
blind work with a clean context (a review, a verification). A subagent building a task cannot start
subagents of its own, the user cannot see it, and its model is the orchestrating session's. A large
feature has no way through lathe yet: rig splits it into child issues and runs them in order, their pull
requests stacked.

## Decision
lathe runs work in one of three ways.

1. **One task**: built in one session, in the repo's main checkout, without a worktree. Subagents and
   processes with a clean context do the blind work: the review lenses, the judge, a UI check.
2. **A split feature**: a feature too large for one pull request is grilled, written as a spec and
   sliced into child issues with their dependencies (rig's spec and slice). The children run **in
   order, in the same session**, each as in way 1, from one agreement up front with a queue for the
   doubts that do not block. Each child's branch is stacked on the one before (`--after`), so the pull
   requests merge bottom to top; after each merge the next one is retargeted. Children run in parallel
   (way 3) only when they pass an independence test: no file, state or order shared.
3. **Tasks in parallel**: each independent task in its own worktree and **its own session**, up to
   `tasks.max` per project. They are started together by a coordinating session, which aligns them,
   starts their sessions, waits on lathe's events and publishes, and builds nothing itself; or the user
   opens a session by hand on a task started with `--worktree`. With a single task, the session builds
   it: the first way. The session is started by a launcher: by default a tmux window when lathe runs
   inside tmux and a background session otherwise; others later (T3 Code, herdr), picked by where lathe
   runs. A subagent stays available with `--launcher subagent`. The hand-back goes through lathe (the
   report sealed with HEAD, the decisions, the events), so every launcher works the same way.

- **Models by role**: each kind of work (building, review, the judge, mechanical work) runs on a model
  set per project, never inherited from the session by chance. The agent's adapter passes it (ADR 0009).
- **Review lenses by risk**: the change's risk tier, computed, never chosen, decides the lenses: none
  for docs only, code for tier 1, code and security for tier 2, and UI when the change touches UI files.

## Consequences
- ADR 0019's subagent launcher stops being the default for tasks in parallel; its rules on leftover
  processes (`lth work done`, `--stop`) and on checking a hand-back against lathe's state stand.
- ADR 0018 stands: the user talks to the coordinating session; a task's session asks nothing.
- New work: a spec and slice in lathe with a run of child issues in order, stacked pull requests and
  their retargeting (#139); lenses by risk tier (#137); models by role (#138); choosing the launcher and
  opening a background session (#140); a UI lens with a browser check (#145).
