# 0048. A permission prompt in a task's window is a wait, told by the hooks

- Status: accepted · 2026-12-31 · amends ADR 0018 and 0035

## Context
lathe knew only what a task's session recorded with `lth`. One stopped at a permission prompt cannot run it, so the
user was told nothing, and tasks stood still for minutes (#328). ADR 0018 has the user answer everything in the
orchestrating session; a permission prompt can only be answered where it is.

## Decision
- **The agent's hooks say it.** One gives what is asked when the agent asks; another says the prompt has waited (Claude
  Code sends it after about six seconds without a key). Together they make the wait `permission`, in `lth status` and
  `lth status --wait`, with the task's window. Only the agent's adapter names them (ADR 0009).
- **They decide nothing.** Both print nothing, exit 0 whatever happens, and record only for the window session `lth work
  open` started in the task's worktree (ADR 0035). The user answers in that window; lathe neither answers nor types there.
- **What it asks stays in lathe.** `lth status` shows the call, on one line and cut; the system notification names only
  the task and its window, since a call may hold paths or commands.
- **The wait ends with the answer.** No hook runs when a prompt is approved, or denied without a comment. But the agent
  writes each call in its transcript once when it makes it and again when it is started or declined: once the call's id
  is there twice, it was answered. lathe looks for that id and reads nothing else of the file. The request does not carry
  it, so a third hook, which decides nothing either, notes the calls of the tools the read hook does not judge. For a
  prompt with no id (the sandbox's network), the file written again well after the request says so. The same agent's next
  call, or the end or start of its turn, ends the wait too; what the rest of the session does never ends a subagent's.
- **What it asked goes with the answer.** Each prompt has a file of its own in the task's folder, deleted once lathe sees
  it answered: at the session's next hook or the next `lth status`.
- **A quiet window is a wait too.** A window session that made no call, wrote nothing in its transcript and logged nothing
  for 20 minutes is reported as `quiet`, or as `gone`, with `lth work open <id>`, when its window is not there any more.
  Not while its task waits for the user for anything else, a review's decision included, or is in review, or while the
  session waits in `lth work wait`.

## Consequences
- Each tool call of a window session writes a small file in the task's folder (`calls/`), outside the repo and readable
  only by the user: its id, a digest of what it does and where its transcript is. The text of one that asks, cut to 300
  characters, is kept only until it is answered.
- `lth install` adds a hook that runs at each call of a tool the read hook does not judge, in every session.
- The transcript's format is not documented. If it changes, the wait ends later, with the agent's next call or turn; after
  a denial with no comment, with the user's next message in that window.
- One prompt is kept per agent. When the same agent makes several calls at once, one beside the prompt may hide what it
  asks or end its wait early: the user accepted this limit. The window is then reported as quiet if nothing goes on.
- A command approved for a subagent is written down only when it ends: until then its wait stays.
- A single command that runs for more than 20 minutes makes its window quiet.
- Sessions in the background cannot be asked, and those lathe did not open are left out.

## The trial
Claude Code 2.1.358, its terminal interface in auto mode, on a tmux server, settings and login folder of its own, with a
local stand-in answering for the model, so that each call was known. Seen:

| Prompt | Answer | What ran after it |
|---|---|---|
| Forced by an `ask` rule (`Bash(touch *)`) | none yet | the request at once, the notification 6.0 to 6.6 s later: "Claude needs your permission", no tool named |
| Forced by another plugin's hook answering `ask` | approved | the same, then the call's own hooks when it ended |
| `ask` rule | approved, a 9 s command | nothing until it ended; its id in the transcript within 0.6 s |
| `ask` rule | "No", or Escape | no hook at all, even 70 s later; its id in the transcript within 0.6 s |
| `ask` rule | "No" with a comment | the end of the turn |
| Two in one turn | approved, approved | a request and a notification each |
| A subagent's, in the default mode | none yet | the main thread's end and start of turn, and another subagent's calls, while it still waited |

A request hook that answered nothing left every prompt as it was.

Then with lathe's own hooks, as `lth install` writes them, on four tasks at once: an `ask` rule on a command and one on a web
page denied, a 9 s command approved and, in the default mode, a subagent's prompt denied. The other plugin's prompt was tried
so too, approved, with the hooks as they were before the last fixes. `lth status` said each 7 to 8 s after the message that
led to it was sent (11 to 12 s on a busy machine), and no longer said it within 1 s of the answer; nothing of what they
asked was left in the tasks' folders. One notification from `lth status --wait` named the four tasks and windows, and not
what they asked.
