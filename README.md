# lathe

A personal harness for coding agents, run as `lth`. Claude Code first; built to be portable to other agents.

Status: in daily use. lathe takes an issue from GitHub or ClickUp through grill, build and deliver with Claude
Code; v0.1.0 is its first release ([#1](https://github.com/ajmasia/lathe/issues/1)).
`lth metrics [<issue>]` gives a task's numbers from its event log (time in each state, judge and review
rounds and their time, CI waits, fix loops, what became of each review finding) or their totals over the closed
tasks, with the share of findings that were false; tokens and cost are not measured yet.

To install it, with git and Node 24 or later, clone a release and run its installer (ADR 0031):

```sh
git clone --branch <release> git@github.com:ajmasia/lathe.git ~/.local/share/lth/source
~/.local/share/lth/source/scripts/install.sh
```

With `XDG_DATA_HOME` set, clone it into `$XDG_DATA_HOME/lth/source` instead. It installs the dependencies, adds the read hook, a session-start hook that tells a session in a task's checkout what the task is, and the skills to Claude Code and puts `lth` in `~/.local/bin`.
`lth version` says which version runs, and `lth update` moves to the latest release (or `--to` one) after showing
what changed. `lth doctor` says what is missing, and `lth uninstall` takes it all away. To work on lathe itself,
use a checkout: `npm ci`, then `node bin/lth.js install`, again after each `git pull`.

What it aims for:

- **Nothing in the repo by default.** Config, state and work files live under your own directories,
  keyed by the repo; a repo carries lathe's files only when you choose so.
- **Nothing leaves without passing a gate.** Commits, pushes, comments, pull requests and notes are
  checked for secrets and private details, and shown to you before they are published.
- **Small.** Code only where an agent's instructions are not enough: guarantees, tested mechanics
  (git, tracker, forge) and state across sessions. Everything else is a skill.
- **Parallel work in worktrees**: each task in its own worktree and session, followed from one orchestrating
  session that tells you when a task waits for you.

See [docs/prior-art.md](docs/prior-art.md) for where the ideas come from.
The decisions taken so far are in [docs/decisions](docs/decisions/README.md).

## License

MIT.
