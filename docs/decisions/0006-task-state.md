# 0006. Task state: a work file, a state file and an event log

- Status: accepted · 2026-12-14

## Context
A task outlives sessions, compactions and machines. ai-rig kept a single work file that both the
agent and the CLI edited, so the state of a task had to be read back out of prose.

## Decision
Each task has a folder in `~/.local/state/lth/repos/<id>/tasks/<task>/` with three files:

- `work.md`: Markdown with a front matter. It holds the intent, the acceptance criteria and the
  evidence for each one (or an explicit `not run`). Humans read it and `lth resume` uses it. **The
  agent edits it.**
- `state.json`: the task's state in an explicit machine: `new → aligned → building → built →
  delivering → in_review → done`, plus `blocked`. **Only the CLI writes it.** It changes only
  through `lth` commands that validate each transition.
- `events.jsonl`: an append-only log of what happened (transitions, publications, scanner warnings,
  timings). **Only the CLI writes it.** It holds the metrics from day one.

Every command answers in JSON with a typed exit code: 0 done, 3 act on this, 1 error.

## Consequences
- A task's state is never inferred from text, so a dashboard (`lth status`) and, later, an
  orchestrator read it directly.
- The agent cannot move a task by editing a file; it has to run the command that checks the move.
