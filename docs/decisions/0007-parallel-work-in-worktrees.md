# 0007. Parallel work in worktrees with a swappable launcher

- Status: accepted · 2026-12-14

## Context
Working on several tasks at once is a real need, and the first step towards a factory (ADR 0010).
Each task needs its own checkout and its own agent session. Agents' built-in worktrees live inside
the repo, which ADR 0002 rules out.

## Decision
- `lth work start <id> --worktree` creates the task's worktree outside the repo, under
  `~/.local/share/lth/worktrees/<id>/<branch>`. It warns when the task overlaps other open branches
  and proposes stacking on them.
- `lth work open <task>` starts an agent session in that worktree through a **swappable launcher**:
  - tmux when present, the default: a new window running the agent with `lth resume` as its first
    message;
  - otherwise, print the command to run;
  - or start a background session of the agent.
- `lth status` is the board of every task: worktree, pull request, CI, whether it waits for the
  user. `lth work done` removes the worktree once the task is closed.
- Preparing a worktree (installing dependencies) and its own port come from the repo's config. The
  number of tasks at once is limited, by default 3.

## Consequences
- The launcher is an interface: a new terminal or agent is a new implementation, not a change to the
  task flow.
- The orchestrator that starts tasks without the user comes later, once each step works by hand.
