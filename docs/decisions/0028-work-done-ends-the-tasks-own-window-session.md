# 0028. `lth work done` ends the task's own window session

- Status: accepted · 2026-12-23 · amends ADR 0019

## Context
ADR 0019 lets `lth work done --stop` stop only what the agent's session running it started in the task's
worktree. The session `lth work open` starts in a tmux window is not that: tmux starts it, so lathe listed
it as someone else's and the user had to find its window and quit it by hand (#202, #173, #153). It was
found running because closing a window only signals its session, which takes a moment to end, and lathe
looked at once.

## Decision
- **lathe records what it opens.** `lth work open` writes the window's process and when it started in the
  task's log. The pair names one process: a pid given to another since is not the task's.
- **It waits before it looks.** Once the window is closed, `lth work done` gives the session up to 10 seconds
  to end, then lists what still runs.
- **`--stop` ends the task's session too**, and what that session started, with the user's OK as before.
  Without it, a session still running keeps the worktree and is named as the task's.
- **Nothing else is stopped.** A pane the user opened in the task's window stays open when the task's is
  closed, and any other process is only listed. The session lth itself runs in is left.

## Consequences
- A window opened before lathe recorded its process is found by its name and folder. With a single pane it is
  closed, as before, and its session is listed as not lathe's if it does not end. With more than one, nothing
  says which is the user's: the window is left open and named for the user to close, and the worktree is kept.
- Outside Linux only the recorded process is checked, not what it started.
