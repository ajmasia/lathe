# 0010. Scope of v0.1 and the direction towards a factory

- Status: accepted · 2026-12-14 · its first milestone and done-when superseded by ADR 0016

## Context
lathe has to replace ai-rig without repeating its growth. The first milestone has to be small enough
to finish and complete enough for lathe to build itself.

## Decision
- **v0.1: lathe builds itself.** In order:
  1. base: config, repo identity, text and git, with ai-rig's tests ported;
  2. the read hook and the outbound scanner (ADR 0003);
  3. GitHub on the tracker and forge contract (ADRs 0004, 0005);
  4. task state, `lth resume`, worktrees and `lth status` (ADRs 0006, 0007);
  5. skills: setup, grill, build, deliver;
  6. the handover from ai-rig (ADR 0001).
- **Done when** a lathe issue goes through the whole cycle with lathe alone, without ai-rig: start,
  work file, worktree, push, pull request through the scanner and preview, review and closing.
- **After the handover**: ClickUp, checked against its real API, is the first milestone and enters
  the first public version. The clean-context reviewer, the vault, syncing config between machines,
  the level 1 tool engine, `connect`, an autonomous run and other agents come later, each when it is
  needed.
- **Factory** means parallel work on tickets: several tasks, each in its own worktree and session,
  with the user approving at the preview. v0.1 lays the ground for it (the state machine, JSON
  outputs, the event log), not the orchestrator.

## Consequences
- Until the handover, spec and slice still run with ai-rig.
- Each later station is built and used by hand before anything automates it.
