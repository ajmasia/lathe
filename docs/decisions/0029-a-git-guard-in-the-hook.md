# 0029. A git guard in the hook, matched as plain text

- Status: accepted · 2026-12-28 · amends ADR 0003 · amended by ADR 0047 (a task handed over)

## Context
`lth` guards what it publishes, but the agent can still run `git` and `gh` itself: commit or push on the base
branch, push by force over someone else's commits, merge a pull request, or add an ignored file by force. Each is an
accident ADR 0003 means to stop, and none of its four pieces does. ADR 0003 also rules out a shell parser: ai-rig's
never converged.

## Decision
- **A fifth small piece, the git guard**, in the hook `lth install` already sets up, behind the agent's adapter (ADR
  0009). It refuses:
  - a commit or a push on the base branch;
  - a force push without a lease (`--force`, `-f`, a `+` refspec, `--mirror`);
  - `gh pr merge`: only the user merges;
  - `git add --force`.

  Each refusal says why and what to run instead.
- **It holds only in a repo lathe is set up in**, one with a config of its own. The hook is installed at user level and
  runs in every repo the agent works in; elsewhere, as in a notes repo with only `main`, every git command goes through.
- **It matches plain text and parses no shell.** It reads the words the outbound scanner already tells apart, and
  knows a few plain forms of these commands. It follows a `cd`, `git -C` and a switch of branch earlier in the same
  command, so `git switch -c feat/x && git commit` goes through.
- **It fails open.** A command it cannot read, a repo named another way (`--git-dir`), a base it cannot resolve or an
  error of its own lets the command through, in silence. The read hook around it still fails closed: a call the hook
  cannot read at all is denied, as ADR 0003 says.
- **The base branch** is the repo's `git.base`, then the default branch git recorded for origin, then `main` or
  `master`. The remote is never asked: the hook must answer at once.
- `lth doctor` asks the installed hook itself whether it refuses, so a copy of lathe older than the guard shows.

## Consequences
- An agent set on getting round it can: a script, an alias, a variable or `gh api` is not seen. That is the threat
  model of ADR 0003, accidents, not a gap to close with more parsing.
- Only `&&` carries a switch of branch to what follows. After `||`, `;`, `|` or a new line the switch may have failed,
  so a commit or push there is refused when any branch the checkout may be on is the base.
- A repo with no config is not guarded; `lth doctor` says so there.
- A repo's first commit goes through: there is no other branch to make it on yet.
- The rest of ADR 0003 stands.
