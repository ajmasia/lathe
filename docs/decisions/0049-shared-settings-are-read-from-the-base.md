# 0049. How shared settings are found, written and accepted

- Status: accepted · 2026-12-31 · amends ADR 0043

## Context
ADR 0043 puts the settings a team shares in `lathe.yaml` beside the wiki, read from the base branch, with its commands
waiting for the user's yes. Building it (#342) left open which branch that is when the file itself names a base, whether an
external adapter is a command, how the yes is given, and who writes the file.

## Decision
- **Where the file is read** is never the file's to say: the branch the user's own `git.base` names, else the default
  branch git recorded for origin, as origin has it. A local copy of that branch counts only when origin has none. A
  `git.base` in the file says where tasks start and what a branch is measured from, and nothing else. A team whose base is
  not its default branch takes the file to both; `lth doctor` says when the default branch lacks it.
- **With no place set, the repo is looked at too**: a base that holds `docs/wiki/lathe.yaml` means that the wiki is in the
  repo, so a fresh clone needs nothing set. A place the user chose, `none` included, wins.
- **The shared keys are a closed list**, in `src/shared.ts` and `docs/configuration.md`, with `clickup.workspace` in it. Any
  other key has no effect, and `lth doctor` names it.
- **What makes lathe run something is a command**: `commands.*`, `worktree.setup`, `env.up`, `env.status`, `env.down`,
  `env.reset`, and a `tracker` or `forge` that is `tool:<name>`, since it runs a program of the machine.
- **`lth config accept` shows the commands that wait and takes the user's yes** by the hash of what it showed, kept with
  lathe's state on that machine as the text itself. One that changes is asked about again, with the text it had. A task's
  session cannot accept. A command the user set themselves needs no yes, and their empty value turns a shared one off.
- **A shared value that could do harm before it is checked is refused**: a base that is no plain branch name, a branch
  pattern a shell would read as code, a command with characters that hide text.
- **`lth config set --shared` writes the file**: in the repo, on the branch checked out and never on the base; outside, in
  the wiki's folder, and never over another repo's.
- **The branch the file is read from is guarded as the base is**, when the two differ: no commit, no push and no shared setting
  goes on either but through a pull request. A file that cannot be used leaves that branch guarded.

## Consequences
- A shared file that is not valid stops what reads a setting, since taking it as empty would drop the sensitive paths.
- Each setting read in a repo costs a few more git calls.
- The yes is kept on trust, as every approval is: it guards against accidents, not against an agent set on getting round it.
- Bringing a project that already uses lathe to a `lathe.yaml` is #360 (ADR 0050).
