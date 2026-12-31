# Configuration

lathe keeps your settings outside the repo ([ADR 0002](decisions/0002-nothing-in-the-repo.md)), in two YAML files
in `~/.config/lathe` (`$XDG_CONFIG_HOME/lathe` when that is set):

- **The repo's**: `repos/<host>/<owner>/<repo>.yaml`, keyed by the repo's remote, so every clone and worktree of
  it finds the same settings. `lth repo` says which id and file a repo has.
- **Yours**: `config.yaml`, this machine's settings apart from any repo.

Read and write them with `lth config get <key>` and `lth config set <key> <value>`; for your own file, put `--user`
right after `config`: `lth config --user set <key> <value>`.
A key with a dot is nested (`commands.test`). A task's own session may not set config: set it from the main
checkout. Where a key is read from both files, the repo's wins.

A project may also keep the settings its team has in common in a third file, `lathe.yaml`, beside its wiki: see
[Shared with the team](#shared-with-the-team). Your own value wins over it.

## The repo

| Key | What it sets |
|---|---|
| `tracker`, `forge` | Where the issues and the pull requests live: `github`; `clickup` as tracker with `github` as forge; or `tool:<name>`, an external adapter run as `lth-tool-<name>` from your `PATH` (its `repo.can-write` operation, given an `author`, answers true or false; without it lathe says it cannot tell who can write) |
| `git.base` | The base branch; otherwise the default branch git recorded for origin, then the one origin reports, then `main` or `master` |
| `git.branch` | The branch name pattern, from `{type}`, `{ticket}` and `{slug}` |
| `git.pr_title` | The pull request title pattern, from `{summary}` and `{ticket}`; Conventional Commits when unset |
| `git.subject_max`, `git.body_max_lines` | A commit message's limits: 72 characters and 10 lines by default |
| `commands.test` | The repo's test command, which `lth test` runs, and `lth pr create` on a branch behind its base merged with it |
| `commands.test_changed` | A command for the tests a change touches, with `{base}` where the task's base goes (`npx jest --changedSince {base}`); the build skill runs it while working, and the judge may run it as well |
| `test.timeout` | How long the suite may run, in seconds |
| `<what>.model`, `<what>.timeout` | The model and the limit in seconds (600 by default) of the judge, the review lenses and the verifier of a blocker: `judge`, `review` and `verify` in place of `<what>` |
| `worktree.setup`, `worktree.setup_timeout` | The command that prepares a task's new worktree (`npm ci`, say), and the throwaway checkout a branch is tested merged with its base in, and its limit in seconds, 600 by default |
| `worktree.port_base` | Where the ports for tasks' apps start: each new worktree gets the next free port after it, for a dev server, and `lth env up` gives one to a task that has none yet (a worktree made before it was set, or no worktree) |
| `env.url` | Where the repo's app answers on this machine: `localhost`, `127.0.0.1`, `[::1]` or a `*.localhost` host |
| `env.up`, `env.status`, `env.down`, `env.reset` | The commands `lth env` runs in the task's checkout: start the app (in the foreground; lathe puts it in the background), succeed once it answers, stop it, and put its test data back |
| `env.timeout` | How long `lth env up` waits for `env.status`, and any other of these commands may take, in seconds, 120 by default; one run of `env.status` has 10 at most, and is then asked again |
| `env.test_data` | What test data there is and where, as free text; only `lth env status` shows it |
| `ui.paths` | The files that are the interface, as globs; unset, `**/components/**`, `**/templates/**` and any `tsx`, `jsx`, `vue`, `svelte`, `css`, `scss` or `html` file. `lth resume` says whether a task's change touches one, its review gets the `ui` lens ([ADR 0039](decisions/0039-a-ui-lens.md)), and its pull request needs screenshots then ([ADR 0034](decisions/0034-screenshots-of-the-interface.md)) |
| `tasks.max` | How many tasks may have a worktree at once, three by default |
| `risk.tier2` | The sensitive paths, as globs: a change to one gets the security lens too |
| `forge.required_checks` | The checks the base requires, when the forge does not say |
| `approvals` | `all` (the default): you approve every publication; `policy`: lathe posts a merged pull request's closing summary and installs after a merge itself, then reports them ([ADR 0023](decisions/0023-an-approval-policy.md)) |
| `language` | The language the skills write pull request descriptions, issue bodies, comments and closing summaries in, as a code (`es`, `pt-BR`); English when unset. Titles (issue and pull request), code, commits, lathe's own files, the Risk section and the required headings stay in English ([ADR 0033](decisions/0033-published-text-in-the-repos-language.md)) |
| `pr.draft` | Whether the deliver skill proposes a draft pull request; false by default |
| `pr.reviewers` | Reviewers to propose in a pull request's preview, beside CODEOWNERS and recent reviewers |
| `compact.mid_task`, `compact.hold_max` | What happens to an automatic compaction while a task builds: `ask`, `defer` or `auto`, up to a ceiling in tokens |
| `clickup.workspace`, `clickup.list`, `clickup.statuses.<step>` | For ClickUp: the workspace, the list and the list's status for each step (`in-progress`, `done`) |
| `vault.place` | Where the project's wiki lives: `repo` (`docs/wiki/`, through pull requests), an absolute folder outside the repo, or `none`. It wins over `vault` and `vault.project` ([The knowledge vault](vault.md)) |
| `vault.project` | The repo's folder in your knowledge vault, when `vault.place` is not set; with `vault`, it turns the vault on |

`env.url` and the `env.*` commands may use `{port}`, the task's port (`worktree.port_base`), which the commands also
get as `PORT`. A free port is one no other open task holds and nothing on this machine listens on. lathe refuses one aimed at a host that is not local ([Security](security.md)).

## Shared with the team

`lathe.yaml` lives beside the project's wiki, wherever that is ([The knowledge vault](vault.md)), so a colleague, or you on
another machine, does not set the same things again
([ADR 0049](decisions/0049-shared-settings-are-read-from-the-base.md)):

```yaml
repo: github.com/owner/repo
tracker: github
commands:
  test: npm test
risk:
  tier2: "src/auth/**, .github/**"
```

- **In the repo** it is `docs/wiki/lathe.yaml`, read from the base branch as origin has it, never from your checkout: a
  change has effect once it is merged. A fresh clone finds it with nothing set.
- **Outside**, it is found once you set `vault.place` to the wiki's folder, and only when its `repo` names this repo
  (`lth repo` gives the id).

`lth config set --shared <key> <value>` writes it: in the repo, on the branch you are on, never on the base, for you to
commit; outside, in the folder. To share at once the settings you already have, `lth setup upgrade` writes them all, less those
you name with `--leave`, and takes out of yours the ones it shared ([guide](guide.md#set-a-repo-up-once)).

| Shared | Not shared |
|---|---|
| `tracker`, `forge`, `forge.required_checks` | `approvals`, every key under [Yours](#yours) and the scanner's lists |
| `git.base`, `git.branch`, `git.pr_title`, `git.subject_max`, `git.body_max_lines` | `vault.place`, `vault.project` |
| `commands.*`, `worktree.setup` | `worktree.setup_timeout`, `worktree.port_base`, `test.timeout`, `tasks.max` |
| `env.*` | The models and limits of the judge and the reviewers |
| `risk.tier2`, `ui.paths`, `language`, `pr.draft`, `pr.reviewers` | `compact.*` |
| `clickup.workspace`, `clickup.list`, `clickup.statuses.<step>` | The ClickUp token, and any other key |

A key that is not shared has no effect in the file, and `lth doctor` names it.

**Which value counts.** Yours, an empty one included: `lth config set env.down ''` turns a shared `env.down` off for you.
Two keys differ: `risk.tier2` adds your paths to the shared ones and takes none away, and `clickup.statuses` is taken
step by step. `lth config get <key>` gives the value in use and where it comes from.

**Commands wait for your yes.** `commands.*`, `worktree.setup`, `env.up`, `env.status`, `env.down`, `env.reset`, and a
`tracker` or `forge` that is `tool:<name>`, make lathe run something someone else wrote. Each stops what needs it until you
accept it on this machine: `lth config accept` shows them, and runs again with `--approve <hash>` on your OK. One that
changes is asked about again. A command you set yourself needs none of this.

**A shared `git.base`** says where tasks start, not where the file is read: that is your own `git.base`, else the
repo's default branch. A team that works on `develop` takes `lathe.yaml` to the default branch too, or a fresh clone does
not find it; `lth doctor` says so.

## Yours

| Key | What it sets |
|---|---|
| `vault` | The knowledge vault's folder, an absolute path; off until it and the repo's `vault.project` are set ([The knowledge vault](vault.md)) |
| `session.launcher` | How `lth work open` starts a task's session: `tmux`, `background`, `print` or `subagent` |
| `session.permissions` | The permission mode a task's session runs with, in a tmux window or in the background |
| `notify.command` | The command that notifies you when a task waits for you; `none` for no notification, the system's own when unset |
| `read.allow` | The credential files the agent may read, exact paths split by commas ([below](#credential-files-the-agent-may-read)) |
| `compact.window` | The context size, in tokens, at which the agent compacts; at least 100000. `lth install` writes it to the agent's settings |

`compact.mid_task` and `compact.hold_max` may be set here too, for every repo. A hold needs both `compact.window` and
a `compact.hold_max` above it, kept below your model's context limit
([ADR 0032](decisions/0032-lathe-sets-the-compaction.md)); `lth doctor` says when nothing can be held.

## Credential files the agent may read

The read hook ([Security](security.md#the-read-hook)) denies credential files in every session on this machine. To let the
agent read one, such as a token you made for it, run this in a terminal of your own, outside the agent:

```sh
lth config --user set read.allow "~/.config/example/api-token"
```

It shows what is added and removed, and changes nothing until you type `yes`. It replaces the whole list: name the files
already in it too, split by commas. An empty value clears it. A list written in the file by hand, or brought from another
machine, is not used until you say yes to it this way.

Each entry is the exact path of a file that exists: a glob, a folder or a link is refused. If one stops being usable, its
file deleted say, nothing in the list is allowed until you fix it; `lth doctor` lists the files and says so.

## The scanner's lists

The outbound scanner ([Security](security.md)) also reads two lists of your own, one entry per line, in
`~/.config/lathe/scanner/`: `words`, strings that must never leave, and `allow`, strings it may
let through. Keep them to yourself: they are never part of a repo.

## From `~/.config/lth`

Up to 0.3.4 the folder was `~/.config/lth`. The first `lth` command (or hook) that needs a setting copies `config.yaml`,
`repos/` and `scanner/` from there to `~/.config/lathe`, with their permissions, and the next answer says so once, as
`notice` ([ADR 0044](decisions/0044-settings-in-config-lathe.md)). From then on lathe reads and writes only the new folder.

- The old folder is never changed or removed. `lth doctor`, under `settings folder`, says when you can remove it. A
  session opened before you updated lathe still reads it: close those first.
- A file that is in both folders with different content stops lathe, which names it and changes neither. Leave the
  content you want in `~/.config/lathe`, move the other file out of `~/.config/lth`, and run `lth` again. Until then a
  `git commit` or `git push` by the agent is denied, because the scanner would miss your lists.
- A file that is a link out of the old folder, to your dotfiles say, stays a link to the same place.
- `~/.local/share/lth` and `~/.local/state/lth` stay where they are, and the command is still `lth`.
