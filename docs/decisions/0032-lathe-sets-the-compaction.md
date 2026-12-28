# 0032. lathe sets the agent's compaction window, and may hold a compaction mid-task

- Status: accepted · 2026-12-28 · amends ADR 0009

## Context
A session that compacts in the middle of a task loses the detail it was working with, and the agent's default
window lets the context grow large before it does (#156). Until now lathe wrote nothing in the agent's settings but
its own hooks. ai-rig set the window and held a compaction mid-task (its ADR 0009 and #159).

## Decision
- **`compact.window` is a user setting** (`lth config --user set`): the agent's settings are one for every repo, and
  lathe writes nothing in a repo (ADR 0002), so a repo value is refused. It is a whole number of tokens, at least
  100000; lathe has no default.
- **`lth install` writes it into the agent's settings only when it is set**, with the backup it already keeps, and
  records what it wrote and what was there before. With the setting unset, and at `lth uninstall`, lathe takes back
  only its own value, unchanged, and puts the user's back; a value the user changed after lathe's is theirs.
- **Holding an automatic compaction while a task is building** (#242) uses hooks behind the adapter, reads its
  settings (`compact.mid_task`, `compact.hold_max`) at each compaction with a repo override, never asks in a task
  session nobody is attached to, and fails open: anything it cannot tell lets the compaction go ahead.
- **The ceiling is the user's, above the window.** Claude Code compacts when the context reaches the window, so a
  hold needs `compact.hold_max` above `compact.window`; and a compaction held at the model's real context limit fails
  the request, which lathe cannot see. lathe holds only when both are set, the ceiling above the window, and the user
  keeps it below their model's limit; `lth doctor` says so. There is no default ceiling.
- Only the adapter names the agent's setting and hook events (ADR 0009).

## Consequences
- A window set for a model with a larger context is written as it is: the user sets it for the model they run.
- `lth install` is again what changes the agent's settings; running it after a change of the setting applies it.
