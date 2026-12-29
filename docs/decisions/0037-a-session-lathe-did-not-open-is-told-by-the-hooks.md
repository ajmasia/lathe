# 0037. A session lathe did not open is told of its messages by the hooks

- Status: accepted · 2026-12-29 · amends ADR 0035 and 0036

## Context
A session the user starts from a printed command, or another tool runs (ADR 0036), learned of an answer only through
`lth work wait` or `lth resume`. And a printed command never took the place of a session lathe had opened: with a
background one that had ended, `lth work send` opened it again beside the session the user had started (#237).

## Decision
- **A prompt's hook tells the turn it starts.** When messages wait unread for the task whose worktree the session is in,
  the hook of ADR 0035 adds a line to its context: how many, and to run `lth resume <id>`. Never their text, and
  nothing is marked read. It is the same for any session there, whoever opened it.
- **The user hears of the unread ones.** `lth status --wait` reports a message such a session has left unread for 10
  minutes, its task quiet and no wait running, with the worktree it works in: a turn there, with any prompt, is enough.
  lathe types nothing into it.
- **An opening takes the place of another only once that one is gone.** One with `print` or `external` counts as the
  task's session once the process lathe opened before has ended, or its pid is another process's. A subagent has no
  process to follow, so an opening after it, which the user asked for, takes its place at once.
- **An opening counts only for the worktree it was made in.** Once the task gets another, its earlier sessions are not
  its session any more: until one is opened there, `lth work send` and `lth status --wait` say to run `lth work open <id>`.
- **Nothing is opened beside it.** While the task's session is one lathe did not open, `lth work send` leaves the message
  in the inbox and says where the session is. A task in a tool's worktree counts so even if `lth work open` never ran.
  `lth status` names the launcher by the same rules.

## Consequences
- A printed command that is never run keeps an ended background session from being opened again by `lth work send`:
  `lth work open <id>` does it, and the answer says so.
- lathe does not know whether such a session runs, nor whether its turn ended: a long step that logs nothing may be
  reported as unread. An idle one is not woken; an adapter per tool may do it later (#260).
