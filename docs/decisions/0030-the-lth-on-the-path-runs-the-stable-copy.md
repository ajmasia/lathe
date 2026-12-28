# 0030. The `lth` on the PATH runs the stable copy

- Status: accepted · 2026-12-28 · amends ADR 0009

## Context
The skills, the hints and a task session's prompt all say `lth <command>`, and ADR 0009 counts on an `lth`
on the `PATH`, but `lth install` put none there (#115): a session had to find `node <checkout>/bin/lth.js` by
itself. The code it runs could be the checkout's, always the latest, or the copy the read hook already runs
(#111, ADR 0003), the last commit that was installed.

## Decision
- **`lth install` writes a launcher, `~/.local/bin/lth`**: a two-line shell script that runs the Node that
  installed it on the stable copy's `bin/lth.js`. The hook and `lth` are always the same code, at the same commit.
- **The stable copy, not the checkout.** lathe is built with lathe: a branch checked out in the main checkout, or
  one that does not load, would change or break the `lth` of every repo and session on the machine. A change
  reaches it when it is installed, as it reaches the hook.
- **The copy installs nothing.** It has no commits to copy, so `lth install` from it is refused and names the
  checkout it came from: an update is `node bin/lth.js install` there. The copy holds the skills too, so
  `lth uninstall` works from it.
- **lathe's launcher is known by its exact text and by running a copy in lathe's own folder.** Anything else at that path (another program, a link, a launcher
  the user edited) is never overwritten or removed; `lth install`, `lth uninstall` and `lth doctor` say so.
- **lathe edits no shell profile.** When `~/.local/bin` is not on the `PATH`, `lth install` and `lth doctor` give
  the line to add. A launcher that is missing or shadowed is a note in doctor: it does not stop lathe.

## Consequences
- To try a change to lathe before it is installed, run `node bin/lth.js` in its checkout or worktree; `lth` there is
  still the installed copy. `lth doctor` says which commit each runs.
- A Node that is removed breaks the launcher and the hook together; `lth doctor`, run with `node bin/lth.js`, says so.
