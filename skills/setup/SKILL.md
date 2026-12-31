---
name: lth-setup
description: Sets a repo up for lathe once, in conversation - lth setup detect proposes the tracker, forge, base branch, commands, worktree setup and local environment from the repo, the user confirms or corrects them in one round, and lth config set saves them outside the repo; where the project's wiki lives among them; then it creates the labels lathe uses that the tracker lacks, on the user's OK. Use when the user asks to set up, configure or adopt a repo for lathe, or when lth doctor says the repo has no config.
---

# Setup

One round with the user, then the repo's config is written outside the repo. Every step goes through
`lth`; nothing is written in the repo: a wiki the user wants there enters later, with its first task's pull request.

## 1. Detect

Run `lth setup detect` from the repo. It answers JSON with a proposal per key and where it came from:

- `tracker` and `forge`: from the repo's remote (`github` on github.com).
- `git.base`: the base branch.
- `commands.test`, `commands.typecheck`, `commands.lint`, `commands.format`: from the repo's
  package scripts, when it has them.
- `commands.test_changed`: the tests a change touches, when the test script runs jest or vitest. `{base}` in it stays as
  written: lathe fills in each task's base. Another runner with such an option: the user says the command.
- `worktree.setup`: the command that installs the dependencies in a task's new worktree, from the repo's lockfile.
  `lth work start --worktree` runs it there, its install scripts included; `worktree.setup_timeout` is its limit in
  seconds, 600 when unset. A repo that needs more (a build, another package manager): the user says the command.
- `env.up`, `env.down`, `env.reset`: the commands that start the repo's app on this machine, stop it and put its test
  data back, from its package scripts or compose file. `lth env up` runs `env.up` in the background, so it stays in
  the foreground (`docker compose up`, with no `-d`).

- `ui.paths`: which files are the interface. A change to one opens no pull request without its screenshots. Unset, lathe's
  default set counts: components, markup, styles and templates. Look at the repo's tracked files and propose globs, split
  by commas, when the default misses its views (another extension or folder) or takes in files that show nothing (tests,
  stories, generated HTML); propose leaving it unset when the default fits.

- `vault.place`: where the project's wiki lives. `repo` when the repo already carries one; otherwise the user says.

A key it could not propose comes as `null` with the reason.

For a repo with an app to run, complete the local environment in the same round, from its README, its scripts and the
user: `env.url`, where the app answers; `env.status`, a command that succeeds once it does (propose
`curl -fsS -o /dev/null <env.url>`); `env.test_data`, what test data there is and where (a test user, say), which only
`lth env status` shows: name where a password is kept, never the password; and `env.timeout`, the seconds `lth env up`
waits, 120 when unset. `{port}` in the URL and the commands is the port of the task's worktree, when the app can take
one: it needs `worktree.port_base`. lathe refuses any host but this machine: never propose a remote environment. A repo
with no app to run (a library, a CLI) leaves every `env.*` unset. One with an interface needs `env.url` and `env.up`: `lth capture` takes
its screenshots from that app, with the Playwright on this machine (`lth doctor` says when it is missing).

When the user says the repo's tasks live in ClickUp, propose `tracker: clickup` with `forge: github`,
and ask in the same round for `clickup.workspace`, `clickup.list` and the list's status for each step
(`clickup.statuses.in-progress`, `clickup.statuses.done`). Ask too whether the repo names branches and
pull request titles its own way: `git.branch` (`{type}`, `{ticket}`, `{slug}`) and `git.pr_title`
(`{summary}`, `{ticket}`). For a repo shared with a team, ask who reviews its pull requests (`pr.reviewers`, logins
split by commas) and whether they open as drafts (`pr.draft`, `true` or `false`). The token is the user's to place: tell them it goes in
`~/.config/lathe/clickup-token`, mode 600; never ask for it, and never read that file. Once written,
`lth tools test clickup --issue <id>` checks the adapter and the statuses, reading only.

Exit 1 means lathe cannot run here: show the error and its hint, and stop.

## 2. One round

In one message, in the user's language:

1. The repo's id and where its config will live: `id` and `config` from `lth repo`.
2. Each key with the proposed value and where it came from.
3. For each `null`, what you would propose and why, or that it stays unset.

4. Where the project's wiki lives, the notes and pages lathe keeps of what each task taught (`vault.place`): in the repo
   (`repo`, at `docs/wiki/`, through each task's pull request, so a clone brings it), in a folder outside it (its absolute
   path, on this machine only), or none (`none`: no wiki, and nothing in the repo). A repo with a vault set already
   (`lth config get vault.project`) has it outside: say so, and leave `vault.place` unset if they keep it.

Ask the user to confirm all of it or to correct any key. Ask nothing else, but for a wiki in a public repo (section 3).

## 3. Write

For each confirmed key, `lth config set <key> <value>`, one call per key, with the value in single
quotes. A key the user left unset is not written.

`vault.place` goes last, once the forge is set. For `repo`, exit 3 means that the repo is public or that lathe cannot tell
who reads it: tell the user that anyone will read the wiki, its notes with each task's decisions and evidence included,
and ask again. Only on that second yes: `lth config set vault.place repo --public`. On a no, ask for another place.

Then `lth doctor`. Report its readiness checks; when the read hook is missing, tell the user that
`lth install` adds it at user level, and let them run it.

## 4. Labels

Once the config names the tracker, `lth setup labels` lists the labels lathe uses that the tracker lacks (`missing`):
an issue's `type/*` label gives its branch its type. When some are missing, name them to the user and propose creating
them (on ClickUp they are tags of the list's space, which every list there shares). Only on the user's OK, run
`lth setup labels --create`, which creates exactly those; with no OK, create nothing. When `areas` is false, tell the
user that tasks overlap unseen without `area/*` labels, which are theirs to name and create. When the tracker cannot
create labels, or cannot be read, tell the user what its error and hint say.

## Rules

- Never write anything in the repo: no file, no ignore rule, no agent setting.
- Never guess a value the user did not confirm.
- A correction from the user wins over the proposal; repeat it back in the final report.
