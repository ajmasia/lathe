# 0034. An idle window session is prompted to read its inbox

- Status: accepted · 2026-12-29 · amends ADR 0018

## Context
ADR 0018 has a session in a tmux window wait with `lth work wait`. One that ends its turn without it (#115) sits at
its prompt: `lth work send` left the user's answer in the inbox, and the orchestrating session had to type into the
window by hand (#237).

## Decision
- **lathe prompts it.** When a message is left for a window session that is idle and not waiting, `lth work send` (and
  the result of a publication) types one line into its pane, telling it to run `lth resume <id>`. The answer says so,
  and counts the message as delivered.
- **Always the same line.** The message itself is never typed: the session reads it from its inbox.
- **Only the task's own pane.** The pane's process must be the one `lth work open` recorded (ADR 0028), with the same
  start. A window with the right name or folder is not enough.
- **Only when known to be idle.** The agent's adapter says whether a session is idle (ADR 0009). A session that waits,
  works, asks something or has a command in the background is left alone, as is one the agent says nothing of, and a
  pane the user is scrolling.

## Consequences
- Claude Code's adapter reads the status in the agent's own session file, whose format is not documented. If it
  changes, nothing is typed: the message stays in the inbox and `lth status --wait` says it is unread, as before.
- Text the user left half written in that prompt is sent together with the line: a task's window is not where the
  user writes (ADR 0018).
- A session that is at work when the message comes, and then ends its turn without waiting, is not prompted until
  something else is sent.
