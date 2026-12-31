# 0035. An idle window session is prompted to read its inbox

- Status: accepted · 2026-12-29 · amends ADR 0018 · amended by ADR 0037 and 0045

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
- **Only once its turn ended.** The agent's hooks say so: one records the end of the window session's turn in the
  task's folder, another forgets it when a turn starts. So that this does not hang on one hook, a tool call of the
  session and `lth work wait` returning with a message forget it too. Only the agent's adapter names them
  (ADR 0009). A session with no recorded end is left alone, as is a pane the user is scrolling.

## Consequences
- `lth install` adds a hook that runs at each prompt; like the stop hook it fails open and says nothing.
- A turn the user interrupts records no end, and a session opened before the hooks were installed has none: the
  message stays in the inbox and `lth status --wait` says it is unread, as before.
- Claude Code keeps a status in a file of each session, whose format is not documented: lathe does not read it. So a
  turn another tool's stop hook keeps going after lathe recorded its end is taken as ended until its next tool call.
- Text the user left half written in that prompt is sent together with the line: a task's window is not where the
  user writes (ADR 0018).
- A session that is at work when the message comes, and then ends its turn without waiting, is not prompted until
  something else is sent.
