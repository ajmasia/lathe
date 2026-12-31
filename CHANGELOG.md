# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). Entries are derived from Conventional Commits.

## [Unreleased]

## [0.7.0] - 2026-12-31

### Added

- You can let the agent read chosen credential files, such as a token you made for it: `lth config --user set read.allow "<path>, <path>"`, run in a terminal of your own, shows what changes and waits for your yes. The agent cannot change the list, only exact files are taken, and `lth doctor` lists them (ADR 0051, #364).

### Changed

- The read hook denies the agent writing lathe's own `config.yaml`, or naming it in a shell command, since it holds that list: it reads a setting with `lth config --user get` (ADR 0051, #364).

## [0.6.0] - 2026-12-31

### Added

- A project's settings can be shared: `lathe.yaml` beside its wiki, in the repo or outside it, holds the tracker, the commands, the sensitive paths and the rest that a team has in common, and a fresh clone uses it with nothing set. Your own values win over it, and `risk.tier2` only adds up. In the repo it is read from the base branch, so a branch cannot change its own review (ADR 0049, #342).
- A command from the shared settings, or an external adapter, runs only after `lth config accept` has shown it to you and you have accepted it on that machine, and again when it changes (#342).
- `lth config set --shared <key> <value>` writes a shared setting, in the repo on a branch and never on the base, and `lth doctor` says which keys there have no effect and which commands wait for you (#342).
- `lth setup upgrade` brings a project set up with an older lathe up to date: its wiki goes to the repo, stays where it is or goes to another folder, as you choose, and the settings your team shares go beside it in `lathe.yaml`. It shows every file and setting first, and does each step only on your yes. What goes into the repo is left on a branch for a pull request, and the old wiki stays in use until it is merged. No file is removed: lathe says what you may remove. Ask the agent to "bring this project up to date with lathe" (ADR 0050, #360).

### Changed

- `lth config get` gives the value in use, and says when it comes from the shared settings (#342).

## [0.5.0] - 2026-12-31

### Added

- `lth status` and `lth status --wait` say when a task's session in a tmux window stops at a permission prompt: its window and what the prompt asks. The system notification names only the task and the window. You answer in that window, as before; lathe never allows or denies anything, and the wait ends once you have answered. Run `lth install` for its hooks (#328).
- A window session that has done nothing for 20 minutes is reported too, with no message unread needed; one whose window is gone is said to be gone, with the command to open it again (#328).
- A project's wiki can live in its repo: `lth config set vault.place repo` keeps it in `docs/wiki/`, a folder outside the repo or `none` are the other places, and `lth-setup` asks which. A public repo, or one whose readers lathe cannot tell, is asked about twice. With nothing set, a vault set with `vault` and `vault.project` works as before (#341).
- With the wiki in the repo, a task's note (`lth vault note`, new) and its pages are commits of its branch, made before the review. The pull request's preview lists them, and closing the task writes nothing more to the wiki. Its index and log are rebuilt by lathe from one file per write, so two branches that each add a page merge by themselves (ADR 0045, #341).
- In a repo that is not private, or whose readers the forge does not say, `lth work push` first shows each text of the wiki its unpushed commits hold, with a second review, and pushes only with `--approve <hash>` (ADR 0046, #341).
- Setup offers a repo with no agent instructions an `AGENTS.md` written from it (what the project is, its commands, its layout and its conventions, enough without lathe) and a `CLAUDE.md` that only imports it. `lth setup instructions` shows both texts and, on your yes, leaves them on a branch ready for a pull request. A file already there is never changed (#343).
- `lth doctor` notes a repo with no `AGENTS.md`, without failing (#343).
- `lth work handover <issue>` hands a task over to another machine or person: its criteria with their evidence, its decisions, its next step, its branch and its commit are published on the issue through the scanner and your OK, and the branch is pushed. The task is then not built on this machine until it is taken back (#345).
- `lth work take <issue>` takes a task up from its handover, or back, once you accept what it shows. Evidence from the other machine is kept apart, and the suite, the review and the judge run again (#345).
- An agreement by someone else counts for a task once you accept it with `lth work accept <issue>`, if its author can write to the repo; when the tracker cannot tell, lathe says so first. A text edited after you accepted it has to be accepted again (#345).

### Changed

- `lth vault wiki` writes nothing over a page that changed since its preview, and says so (#341).
- The `AGENTS.md` lathe writes in a new wiki says first that it is the wiki's guide, not the repo's instructions (#343).

## [0.4.0] - 2026-12-31

### Added

- ADR 0043 decides where a project's wiki and shared settings live, for what comes next: in the repo, if the project chooses it and through a pull request, or outside it, with the settings its team shares beside the wiki. It amends ADR 0002 and ADR 0042; nothing changes yet in what lathe writes (#340).

### Changed

- lathe keeps its settings in `~/.config/lathe`: yours, each repo's and the scanner's lists, beside the ClickUp token. The first command copies what is in `~/.config/lth`, says so once and leaves the old folder as it is; `lth doctor` says when you can remove it. A file that differs between the two stops lathe, which names it and changes neither (#347).

### Fixed

- `lth work push`, and a command that is nothing but `git push <remote> <branch>`, are no longer stopped by a finding that is only on another local branch: they are scanned from the branch they push. Any other push is still scanned from every local branch (#330).

## [0.3.4] - 2026-12-30

### Fixed

- The read hook no longer refuses a shell command that holds a key name only code writes, such as `event.key`, `event?.key` or `items[0].key`, when no such file is there; every other key name is refused as before (#335).

## [0.3.3] - 2026-12-30

### Added

- The project page comes to life: a mauve spotlight follows the mouse and brightens the dot grid under it, cards lift and light their border around the pointer, the header blends with the page and, once scrolled, blurs what passes under it and fills its line with the reading progress, a pause button stops every animation, each guide has its own link and opens one at a time, and a jump flashes where it landed; the header links Ideas, and the hero shows the install command whole (#316).

### Fixed

- The project page: a repeated jump through the same link flashes its target once, not twice, and the header is measured as soon as the page loads, so a guide opened from its link always lands below it (#327).

## [0.3.2] - 2026-12-30

### Fixed

- The project page: the hero's glow spans the window and breathes visibly instead of ending in hard edges, the column is wider so the four "What lathe is" cards share a row, scrolling marks every section in the contents, and a scrolling table's edge shade shows at every row (#313).

## [0.3.1] - 2026-12-30

### Added

- `docs/parallel.md`: running work in parallel, from the three ways to run work and the orchestrating and task sessions to tmux, each launcher, notifications, permissions, Orca, T3 Code and Herdr, and the traps; linked from the docs index, the guide and the project page (#302).
- `docs/vault.md`: the knowledge vault and its project wiki, what lathe remembers and where, when the agent uses the wiki, how it differs from the agent's own memory, and its limits; ADR 0042 records its design; linked from the docs index, the configuration page and the project page, with an FAQ entry in English and Spanish (#303).
- The project page: a theme selector (system, light, dark) beside the language, a soft mauve glow and a dot grid, a floating table of contents and section marking, a back-to-top link, copy buttons on code, the install line in the hero, a link on each heading, tables that read on a phone, a skip link and a sharing card (#306).

### Changed

- lathe's brand moves to Catppuccin: the project page in Latte (light) and Mocha (dark) with mauve as its accent and links, every text at 4.5:1 or more; the logos' arrows and the README's badges in mauve (#305).

### Fixed

- A changelog fragment may hold several sections: a later line that is only a section's name starts the next, so a change that adds one thing and fixes another writes one fragment; a section named twice or with no entry stops the release (#301).

## [0.3.0] - 2026-12-30

### Added

- `lth capture` takes `--width <px>` (320 to 3840) and `--scheme light|dark`, and a flow's new `view` step sets them
  from there on, so a change is shown and walked on a phone and in dark mode too; the pull request's preview says each
  screenshot's width and scheme (#288).
- `curl -fsSL https://raw.githubusercontent.com/ajmasia/lathe/main/scripts/install.sh | sh` installs lathe: piped, the
  installer clones the latest release (`LTH_VERSION` picks another, `LTH_REPO` another origin) into lathe's place and
  installs it (#296).
- `lth doctor` warns when Claude Code has the ai-rig plugin enabled, since its skills cover the same steps as lathe's
  (#296).

### Changed

- The project page links its reference pages and decision records to their view on GitHub, and `docs/.nojekyll` lets
  GitHub Pages serve `docs/` as it is, so the page can be published there (#299).

### Fixed

- A task with no port, from a worktree made before `worktree.port_base` was set or with no worktree, gets the next free
  one from `lth env up`, so `lth env` and `lth check` work there; a port something on this machine listens on is
  skipped (#288).

### Removed

- `docs/prior-art.md`; the README credits lathe's inspirations, rsc-harness and ai-rig (#293).

## [0.2.0] - 2026-12-29

### Added

- `lth pr create` tests a branch behind its base merged with it before the preview, in a throwaway checkout outside the
  repo, prepared with `worktree.setup` and removed afterwards. The preview says how far behind the branch is and that it
  passes; a conflict, a failed setup or a red suite is refused with the next step. A green run on the same two commits
  is reused, and a base that moved before the user's OK is tested again.
- A `ui` review lens for a change that touches `ui.paths`, on any risk tier. It reads the diff, the criteria and the
  records of the flows `lth check` walked, screenshots included, and its findings are sealed and gated as the other
  lenses' are. When no flow was walked, the review raises it as a decision for you.
- A project page, `docs/index.html`, in English and Spanish: what lathe is, guides for a new or an existing project and
  every other case, the skills and how to ask for them, the `lth` commands, a FAQ, and four animated flows. `npm run
  site` serves it on this machine; it loads nothing from other sites (#286).
- Talk to the agent as usual: in a repo set up for lathe, a session is told which skill each kind of work goes through and
  names the one it uses before it starts, and a message that asks for work on an issue ("start 42", "empieza la 42") gets
  a reminder of its skill. `/<skill>` still forces one, and a task's own session is not routed (#287).

### Changed

- lathe's CI no longer runs on a push to `main`: the suite runs on each pull request, once a day on `main`, and by hand
  with `gh workflow run ci.yml`. `npm run test:ci` runs 8 test files at a time (#281).

## [0.1.5] - 2026-12-29

### Added

- A prompt in a task's session, whoever opened it, tells the session when messages wait unread for its task. Run
  `lth install` after updating.
- `lth status --wait` reports the messages a session started from a printed command or by another tool leaves unread, and
  the worktree it works in.
- The text `lth work open` gives for another tool's session names the task's port, and `lth work done` says when an
  environment is still recorded as up for an external worktree that is gone.
- An opening with `print` or `external` takes the place of a session lathe opened only once that one is gone, and then
  `lth work send` opens no background session beside it.
- `lth check <issue> --flow <file>` walks a flow in the task's running app: a YAML list of `goto`, `click`, `fill`,
  `expect` and `screenshot` steps, never a script, in a headless Chromium that reaches this machine only. It records the
  steps, screenshots, console errors and failed requests in the task's folder and evidence. A task in a worktree needs
  `{port}` in `env.url`; without an app of its own, `env.url` or Playwright, the check is `not run` with the reason.

### Fixed

- `lth pr create` and `lth pr edit` render the description with the forge's own Markdown before the preview, once the
  scanner passed it, and the preview says when the Risk section or a heading of the repo's template does not show. A
  template heading that lathe misread as missing no longer refuses the pull request when the forge shows it. Without a
  rendering (an external adapter, a failed request or a failed scanner), lathe's own reading holds and the preview says so (#264).
- The README shows its logo by GitHub's theme, not the system's mode, so the dark logo shows on GitHub's dark theme whatever the system says (#279).

## [0.1.4] - 2026-12-29

### Added

- `lth pr create` and `lth pr edit` upload the task's screenshots as the pull request's own attachments, with
  `gh --attach`, and never into the repo. The preview lists each with its path and what it shows, and a changed one needs a
  new preview. An edit uploads only the new and changed ones.
- A change to the interface (`ui.paths`) opens no pull request without screenshots: lathe says how to take them, or which
  `env.*` settings the repo lacks. A description that names a picture the task does not have is refused too. On a forge that takes no attachments, it says so and publishes nothing.
- The build and deliver skills take and show the screenshots, and the setup skill proposes `ui.paths`.
- `npm run release-notes -- <version>` prints a version's section of `CHANGELOG.md`, and cutting a release now ends by
  publishing its GitHub Release with that section as its notes (#266).
- `lth work start <id> --here` takes the worktree and branch another tool made for the task, and `lth work open` then
  gives the text to start its session with in that tool (`--launcher external`). `lth status` shows the task as
  external, and `lth work done` leaves its worktree and session to the tool.

## [0.1.3] - 2026-12-29

### Added

- `lth capture <issue> <path> --name <what-it-shows>` takes a screenshot of a page of the task's running app (`env.url`)
  in a headless Chromium, with the Playwright on this machine, and keeps it in the task's folder. The browser reaches
  this machine only. `lth doctor` says when Playwright is missing.
- `ui.paths` says which files are a repo's interface, with a default set, and `lth resume` whether the task's change
  touches them.

### Fixed

- `lth work send` reaches a window session that ended its turn without `lth work wait`: when the session is idle, lathe
  prompts it in its own window to run `lth resume <id>`, and says so. It types nothing into a window it did not open for
  the task, nor into one whose session waits or works.
  The end of a turn comes from the agent's hooks: run `lth install` again to add the one that says a turn starts.
- `lth work open` with tmux opens the task's window without taking the focus to it.
- A task opened with the `print` launcher shows it in `lth status`, and its session waits for answers as a window's does.
- The Risk section of a pull request is never put inside an HTML comment of the description, where the forge hides it.
- Reviewers are asked one by one: one the forge refuses is reported with its reason, and the others are still asked.
- A pull request template's headings underlined with `===` or `---` are checked like `#` ones.
- `lth pr ready` refuses when the pull request's base on the forge is not its task's.

## [0.1.2] - 2026-12-28

### Added

- `commands.test_changed` takes `{base}`, filled in with the task's base (`npx jest --changedSince {base}`): `lth resume` gives the command as `testChanged` and the judge gets it the same way. The build skill runs it while working, and the whole suite before built, as now; without it, the whole suite. `lth setup detect` proposes it when the test script runs jest or vitest. A base that is not here, or whose name a shell could read as code, is never filled in, and `lth resume` says why (#223).
- `language`, a repo setting (`lth config set language es`), is the language the skills write pull request descriptions, issue bodies, comments and closing summaries in, English when unset. `lth resume` and `lth issue` give it; titles (issue and pull request), code, commits, branches, changelog fragments, lathe's own files, the Risk section and the required headings stay in English (#225).
- `lth env up|status|down|reset [<issue>]` runs a repo's app on this machine, in the task's checkout, from its settings:
  `env.up`, `env.status`, `env.down`, `env.reset`, `env.url`, `env.test_data` and `env.timeout`. `up` starts its command
  in the background and waits for `env.status`; an `up` that fails or runs out of time, and `lth work done`,
  take down what is left up, with `env.down` when it is set. `{port}` is the port of the
  task's worktree.
- An `env.*` URL or command aimed at a host that is not local is refused, when it is set and when it runs.
- `lth setup detect` and the setup skill propose the local environment's settings.

## [0.1.1] - 2026-12-28

### Added

- lathe is documented as ai-rig is: a README with the logo, badges and install steps, and pages under `docs/` for getting started, installing, configuration, security and development, with an index of them, the decision records, prior art and testing. A test keeps the docs honest: every relative link resolves, every `lth` command they name is in `lth help`, and every config key listed is one lathe reads (#250).

## [0.1.0] - 2026-12-28

### Added

- The judge left criteria `unverifiable` only because it had not run the whole suite itself, though the suite had
  passed on that commit (#131). `lth test <id>` runs the repo's `commands.test` in the task's checkout and records
  its HEAD, exit code and summary in the task's folder, outside the repo (not a run that times out, `test.timeout`,
  moves HEAD or changes tracked files); given a green run recorded on the HEAD it
  judges, of the current test command, the judge counts the suite as passing, says so in its verdict (`recorded`) and
  runs only the tests a criterion needs. A run on another HEAD, or a red one, is not used. A quote of a command now
  counts when the command the judge ran, or any command of a `;` or `&&` chain it ran, starts with it, word for word
  (`npm test 2>&1 | tail -15` and `git status; npm test` hold `npm test`); the judge is asked to quote a command as it
  ran it.
  The build skill runs the suite through `lth test` before the judge. ADR 0021 amends ADR 0012.
- The grill tells apart a criterion whose behaviour is settled from one that is still a design question with risks
  (what may be stopped, deleted, published or overwritten, and whose it is), and for the second kind proposes to the
  user either its own issue or its rule and edge cases settled in the agreement before any code (#130).
- A task's session hands publications and milestones to the orchestrating session (#119). Inside a task's worktree,
  `lth comment` and `lth issue create` no longer refuse: they run the scanner and the preview and leave the
  publication pending in the task's folder (an `--approve` there is still refused). `lth status --wait` returns it as
  a `preview` with its exact text. From the main checkout, `lth work publish <id> <n>` previews it again (the scanner
  and the second review run there) and gives its hash, and only then `--approve <hash>` publishes it and `--reject --file <why>` turns it
  down; either result reaches the task's session as a `publication` message in its inbox. `lth status --wait` also
  returns each task's new milestones (moves to aligned, building, blocked and built, each judge round with how many
  criteria are met, each review round) in `progress`, apart from `waits`, from its first wait on (what came before
  is history, not news), and raises a system notification only when something waits for the user. The build skill
  publishes through those commands instead of carrying the text in `## Decisions`, and the orchestrate skill shows
  pending publications and sums up milestones.
- A rebase for a `stale-base` CI failure now counts toward the deliver loop's limit of three attempts, as a fix does
  (#106): when the base moved during every CI run, every failure read `stale-base` and the loop never reached it. A
  push that answers a red CI of cause `stale-base` or of the change itself records `attempt` and `answers` in its
  `pushed` event; the pull request's first commit, a rerun and a failure that is not the change's do not count, and a
  green CI starts the count again. After three, `lth pr checks` keeps the cause, gives `attempts` and says to hand the
  task to the user, and `lth work send --ci` refuses with the same hint. The deliver skill says so.
- `lth metrics [<issue>]` (#64): a task's time in each state (wall-clock), its judge rounds, its review rounds per
  lens, the CI wait of each pushed commit (from its push to CI first settling on it), its fix loops (pushes after a red
  CI, but not one that only caught up with a stale base or a base red too) and its CI reruns, from its event log; with no issue, the sum and the mean per task over the repo's closed tasks.
  To measure CI, `pushed` now records its commit and `lth pr checks` records CI settling green or red on a commit,
  once each way, with when it settled on the forge (red at the first failure, green at the last check; GitHub's
  checks now carry it) and a failure's cause; a commit pushed again counts once, and a task never pushed, never seen
  settling, or logged before this gives those figures as not recorded (`null`). Tokens and cost are
  left for later.
- The orchestrating session (#63, ADR 0017): an `lth-orchestrate` skill that starts tasks in their own worktree and
  session on the user's word, waits on them and delivers them. `lth status --wait [--timeout <s>]` returns once a task
  is built (once its session reported on the branch's HEAD), is blocked, has an open decision (a `[blocking]` line in
  its work file, or a review decision), waits for a preview raised in its session, or has a background session that
  ended with an answer unread, each said once, and raises a system notification naming the task and its tmux window
  or background session (`notify.command` in the user's settings, `none` to turn it off; `notify-send` or `osascript`
  by default). `lth work send <issue> --file <f>` takes the user's answer to the task's session, and `--ci` a CI
  failure caused by the change on the pushed commit, moving the task back to building; the session reads them with
  `lth work wait <issue>`, or through `lth resume` in its worktree. A background session that has ended is opened
  again. The build skill now stops at built in a task session, reports and waits for what comes back.
  `lth work open` takes its launcher from `session.launcher` in the user's settings: `tmux` by default (a window
  inside tmux, the command printed outside it), `background` or `print` to work without tmux; `--launcher` still
  wins.

- `lth pr checks` says, with a failure, where its base stands: how many commits the branch is behind it and which
  failing checks are red on the base's last commit too, and classifies it (`stale-base`, `red-on-base`,
  `red-after-rerun`, or `unknown` to read). `--rerun` starts a failure's failed jobs again, once per commit, recorded
  in the task's log. With `--wait`, a required check that has not reported 10 minutes after the others settled
  (`--missing-after <s>`) is named missing instead of waited on until the timeout. The forge contract gains
  `compare` and `rerunFailed` (`pr.compare`, `pr.rerun` for an external adapter). The deliver skill classifies a
  failure in that order before fixing anything.

- A task session ends at built with `lth work report [<issue>]`: its HEAD, the criteria and their evidence, the
  judge's verdict, the review's rounds and the open decisions, in the task's folder. From the main checkout,
  `lth work push <issue>`, `lth pr create <issue> …`, `lth pr checks <issue>` and `lth work close <issue>` work on a
  task in its own worktree, once its report is for the branch's HEAD (ADR 0017). Inside a task's worktree, the
  commands that publish (push, pull request, comment, issue writes, close) refuse and say to run them from the
  orchestrating session.

- ADR 0017: the orchestrating session starts tasks, waits for their events and does everything that publishes; task
  sessions build, judge and review in their own worktree and end at built with a report sealed with their HEAD.
  Approvals and decisions are answered in the orchestrating session, the grill in the task's window. The prior art
  says what the orchestrator takes from moisesrj97/skills and what it leaves out.

- The knowledge vault: `lth config --user set vault <path>` names this machine's vault folder and
  `lth config set vault.project <name>` the repo's project in it, both outside the repo. `lth work close` writes the
  task's note to `<vault>/<project>/raw/Features|Bugs/<issue> - <title>.md` (intent, criteria with their evidence, the
  judge, the review's rounds, decisions and links to the issue and the pull request), through the scanner, and says
  where; a finding stops the note, never the close, and a note already there is not written again. `lth resume`
  names the project wiki's index (`wiki`) when the vault has one, and the build and grill skills read it before
  working. The layout is ai-rig's, so both share one vault. Without a vault, nothing changes.

- `lth work done` closes what `lth work open` started for the task before removing its worktree: the tmux window
  `lth-<issue>` whose folder is the worktree (a window renamed, moved elsewhere or on another tmux server is left
  alone), and every background session it recorded that still runs, with its whole group (on Linux, a pid now held
  by a process running elsewhere is left alone). A window or session lth itself runs in is left too. The answer says
  what it did (`window`, `session`).

- ClickUp as a repo's tracker, with GitHub as its forge (`lth config set tracker clickup`, `clickup.workspace`,
  `clickup.list`, `clickup.statuses.<step>`). `lth issue` reads a task by its custom id (`PD-81175`) or its own,
  with its tags and every comment; a task's criteria come from a `## Criteria` (or `## Criterios`) section of its
  description, else from its checklists. Starting and closing move the task to the list's statuses the repo maps;
  a step not mapped is reported and the task is not moved. The closing note links the pull request. The token
  lives in `~/.config/lathe/clickup-token` (mode 600), which the read hook denies to the agent, and is sent only to
  ClickUp. `lth tools test clickup --issue <id>` checks the adapter against the real API reading only, and the
  list's statuses against the map.
- `lth issue create`, `edit`, `label` and `list` work on ClickUp too: a task is created in the repo's list with its
  description as Markdown, through the scanner and a preview as on GitHub; labels are the tags of the list's space,
  and a tag the space does not have is refused, naming it; the list is read over every page, newest first, by state
  and with every tag given. ClickUp has no milestones, so `--milestone` says it is not supported there.
- People on both trackers: `lth comment --mention <person>` notifies exactly the people named, as a real mention
  on ClickUp (a tag of the member) and as an `@login` on GitHub; the preview lists who it notifies, which is part of
  the approved hash, and on GitHub also every `@login` already in the text. `lth issue assign <id> --add/--remove
  <person>` changes assignees directly, and `lth issue create --assignee <person>` assigns on creation. A person is
  a member (ClickUp: the repo's list, by name, email or id; GitHub: the repo's assignable users, by login, as
  GitHub gives no name or email for them) or `me`; one
  that matches nobody or more than one person is refused before anything changes. An `@` in the text never becomes a
  ClickUp mention.
- Per-repo branch and pull request title patterns: `git.branch` with `{type}`, `{ticket}` and `{slug}` (default
  `{type}/{ticket}-{slug}`), and `git.pr_title` with `{summary}` and `{ticket}` (default `{summary}`, still
  Conventional Commits). `{ticket}` is the task's id as its tracker shows it.
- Agreements and criteria written in Spanish count: `## Acuerdo`, `## Cambios en el acuerdo`, `## Criterios`.

- `lth issue list [--state open|closed|all] [--label <l>]...` lists issues one line each, reading only, without pull
  requests and with titles by others marked. `lth issue edit <n> [--title <t>] [--body-file <f>] [--milestone <m>|none]`
  changes a title or body through the scanner and the preview, with the milestone part of what is approved; a
  milestone alone, and `lth issue label <n> [--add <l>]... [--remove <l>]...`, change directly, and a label or
  milestone the repo does not have is refused, naming it. The tracker contract and `lth tools test` cover them.
- `lth issue create --title <t> --body-file <f> [--label <l>]...` creates an issue through the scanner (title and body)
  and a preview of the exact title, text and labels, with the second review where the repo is not private; the issue
  is created only with the approved hash, and approving the same hash again answers with the issue it created. A label
  the repo does not have is refused before the preview. The tracker contract gains `labels()` and `createIssue()`
  (`repo.labels`, `issue.create` for external adapters), and CLI options can be given more than once.
- The handover from ai-rig (ADR 0001): lathe builds its own issues. `AGENTS.md` names lathe's workflow (`lth work
  start`, the `lth-setup`, `lth-grill`, `lth-build` and `lth-deliver` skills, `lth resume` and `lth status`), and
  the test that checks every `lth` command and flag the skills name also covers `AGENTS.md`.
- The build and deliver skills (`lth-build`, `lth-deliver`), installed with the others by `lth install`. Build
  takes an aligned task to built tests first, with evidence per criterion, then runs the judge and both review
  lenses and fixes what they find; deliver pushes through the scanner, opens the pull request through the
  user's preview, follows CI until green and closes the task once the user has merged. Neither merges. A test
  checks that every `lth` command and flag the skills name exists, and another walks both skills in order on a
  scratch repo.
- `lth pr create` writes the pull request's Risk section from the change itself: the tier (0 when only
  documentation changes, 2 when a file matches the repo's `risk.tier2` globs, else 1) and the changed files
  grouped by area (the first two levels of each path). An author's own Risk text stays, with lth's part under
  it; the section is part of the preview, so the published body is the one approved. The author no longer has
  to write the section.
- The review (ADR 0013). `lth review <issue> --lens code|security` starts a clean-context reviewer through the
  same mechanics as the judge (the agent's sandbox, lathe's read hook, the checkout checked before and
  after), with tools that only read. Each finding quotes the code with its line and says how to confirm it;
  lth drops a finding whose quote is not in the code, that says nothing about how to confirm it, or that
  raises an earlier one again with no new scenario. The reviewer hears which earlier findings are open,
  fixed or declined; a finding is closed only when a reviewer confirms the fix, quoting the code that fixes
  it. The author may decline a defect with a reason (`--declined "<id>=<why>"`), never a decision, and the
  preview lists every decline. Technical
  findings are to fix; decisions go to the user in the pull request's preview, whose OK answers them. The
  review is sealed with `HEAD` and the criteria; `lth pr create` needs both lenses on the current commit with
  nothing left to fix, and shows the reviews with the preview. After three rounds of a lens with findings
  still to fix, the task is blocked and goes to the user. `review.timeout` and `review.model` as for the judge.
- The judge (ADR 0012). `lth judge <issue>` starts a clean-context subagent in the task's checkout that may
  read the repo and run commands only inside the agent's sandbox, with no network, told to run the repo's
  test commands (`commands.test`, `commands.test_changed`). A verdict is thrown away when the judge moved
  `HEAD`, changed a tracked or untracked file, or wrote into an ignored file that was already there (new
  ignored entries, a test run's caches, are listed in the verdict instead), and that costs a round; and nothing counts as met when it did not run the tests (a command the
  agent's permissions refused did not run). The verdict keeps the end of what each command printed. It gets the issue's criteria, the user's own agreement comments, the diff and the
  work file's evidence, never the author's reasoning, and answers `met`, `not met` or `unverifiable` per
  criterion with a quote. lth drops a quote that is not at that line of the judged commit, or not in the
  output of a command the judge ran; the criterion is then `unverifiable`. The verdict is written in the
  task's folder, sealed with `HEAD`. `lth pr create` refuses a missing or stale verdict and any `not met`;
  criteria left `unverifiable` are shown in the preview, and the user's OK on it answers them. After three
  rounds with a criterion not met, the task is blocked and goes to the user; unblocking it gives three
  rounds again; a passing verdict starts the count again. `judge.timeout` (600 s) and `judge.model` set how long it may take and which model runs it.
- The light pass: `lth judge criteria <issue>` flags vague criteria before work starts, and a new task
  cannot move to `aligned` until every criterion is checkable or the user accepted it (`--accept <n>`).
  The grill skill runs it before marking a task as aligned.
- Commit message checks in the hook: an agent's `git commit` is denied when its subject is over 72
  characters, its body does not follow a blank line, or its body is over 10 lines, saying how to fix it.
  The message is read as git builds it (several `-m`, `-F` files, a heredoc on stdin or in a
  substitution); a commit that opens an editor, reuses a message or builds it at run time passes. The limits are the repo's `git.subject_max` and
  `git.body_max_lines`.
- Parallel tasks (ADR 0007). `lth work start <issue> --worktree` gives a task its own worktree under
  `~/.local/share/lth/worktrees/<repo>/<branch>`, outside the repo, runs the repo's `worktree.setup` there with
  its own `PORT` (from `worktree.port_base`), refuses past `tasks.max` (3 by default), and when an open task
  shares an `area/*` label it stops before making anything, proposing `--after <issue>` or `--apart`. `lth work open <issue>` starts the agent in the worktree
  with `lth resume <issue>` as its first message: a new tmux window inside tmux, otherwise the command printed,
  or `--launcher background` for a session with no one attached, its output kept with the task. `lth status`
  lists every task with its state, worktree, pull request, CI and whether it waits for the user (`--local`
  skips the forge). `lth work done <issue>` removes a done task's worktree, never one with changes.
- Delivery. `lth work push [--force]` pushes the task's branch after the outbound scanner, a rewrite only as
  a lease that must include the remote tip, and reports how far it is behind its base. `lth pr create
  --title <t> --body-file <f>` checks ai-rig's pull request shape (a Conventional Commits title; Problem
  with `Closes #<issue>`, Solution, Testing, How to revert and Risk; no AI attribution), runs the scanner
  and, for a destination others read, the second review, and returns the exact text and its hash; with
  `--approve <hash>` it opens that pull request against the task's base, assigned to the user, and moves
  the task to in review. A stacked task (`lth work start <issue> --after <issue>`) targets its parent's
  branch and its description starts with the parent's pull request. `lth pr checks [--wait]` types CI as
  green, failing, pending, missing (a required check not reported yet, from branch protection or
  `forge.required_checks`) or none. `lth work close <issue> [--summary-file <f>]` closes a merged task's
  issue, posts the summary through the preview, clears its status and marks the task done, idempotently.
- The setup and grill skills. `lth setup detect` proposes the repo's tracker, forge, base branch and
  commands from the repo alone, each with where it came from; the setup skill confirms them with the user in
  one round and saves them with `lth config set`, outside the repo. The grill skill reads the issue through
  `lth issue`, so text by others arrives summarised with its instructions flagged, asks one round with a
  proposal per open point, and publishes the agreement through the preview. `lth install` puts both in the
  agent's user skills folder (`lth-setup`, `lth-grill`); `lth uninstall` removes them, leaving a copy the
  user changed.
- The security subagent at both borders (ADR 0003): `lth issue` replaces what others wrote with a summary
  from a clean-context subagent with no tools, every part that reads like an instruction to an agent
  flagged; the original never reaches the agent and the user's own text passes unchanged. If the subagent
  fails, text by others comes only as its safe line, with a warning, logged. `lth comment` gets a second
  review when the destination is public or its readers are unknown: its findings come with the preview
  and do not block; when it cannot run, the preview says so. Trackers answer `repo.visibility` in the
  contract.
- Task state (ADR 0006): `lth work start <issue>` opens a task outside the repo, with a work file (intent,
  criteria from the issue, evidence, next step), a state file and an append-only event log. It creates the
  branch `<type>/<issue>-<slug>` from the base and moves the issue to in progress (`status/in-progress` on
  GitHub; `issue.status` for external adapters); starting again keeps what is there. `lth work move <issue>
  <state>` is the only way a task changes state: `new`, `aligned`, `building`, `built`, `delivering`,
  `in_review`, `done`, and `blocked`, which returns to where it was; every other move is refused naming the
  allowed ones. `lth resume [<issue>]` gives the state, criteria, evidence and next step, for the branch's
  task by default. The read hook denies the agent's file tools writing a task's state or any event log.
- GitHub on lathe's tracker and forge contract, through `gh` and its login: `lth issue <n>` gives an
  issue with its labels and every comment (all pages), with what others wrote marked and flattened to a
  safe line whose mentions notify nobody. `lth comment <n> --body-file <f>` runs the scanner and returns
  the exact text and its hash without posting; with `--approve <hash>` it posts that text only, and
  records the post in the repo's event log. External adapters are `lth-tool-<name>` executables speaking
  the same contract as JSON (`tracker: tool:<name>` in the repo's config); a conformance suite proves
  GitHub and a stand-in, and `lth tools test` proves an adapter reads and, if read-only, cannot write.
- The outbound scanner on git: a `git commit` or `git push` the agent runs is checked first, from the same
  hook, for secrets (patterns, entropy, and gitleaks when installed), home paths, the user's name, email,
  user name and host name, and the words in `~/.config/lth/scanner/words`. Commits are checked on their
  staged changes and message, pushes on every unpushed commit and its branch name. A finding stops the
  command, says what kind and where without repeating it, and how to recover; strings meant to be published
  go in `~/.config/lth/scanner/allow`. If the scanner fails, the command goes ahead with a warning recorded
  in the repo's event log. Nothing is installed in the repo.
- The read hook: credential files (SSH and GPG keys, cloud, registry and forge credentials, `.env` files,
  token files, shell histories, the agent's own credentials) are denied to the agent's file tools and, as
  plain-text paths, to its shell commands. It fails closed: its own errors deny, and it is registered so a
  crash or a timeout blocks too. Every denial carries a recovery hint.
- `lth install` and `lth uninstall` add and remove the Claude Code integration at user level, backing up
  the settings first (mode 600) and leaving them as they were on uninstall.
- `lth doctor` reports whether the read hook is installed and will run, and whether a network sandbox
  contains the agent.
- A thin agent adapter with Claude Code behind it: no other code names an agent's tools or files.
- Lint and format: ESLint with `typescript-eslint` and `@stylistic` enforces code laid out in blocks
  separated by blank lines, Prettier formats and wraps long lines; `npm run lint` and `npm run format`,
  and CI runs the lint (ADR 0015). The existing code is formatted.

- `lth git`: root, main worktree, branch, base (from `--base`, the repo's config, `origin/HEAD`, what
  the remote reports, or `main`/`master`), the merge base a branch is measured from (the newer of
  the local and remote base's) and the files it changed, the same from any subdirectory or worktree.
- Commands refuse unknown options, `--x=v` forms, options without a value and extra arguments before
  running.
- `lth` runs from any repo with Node 24 and no build step: `help`, `repo` (the repo's id, from its
  normalised remote or its root commit), `config get|set` (kept outside the repo) and `doctor` (health
  and readiness apart). Every command answers in JSON with exit code 0, 3 or 1.
- CI runs the type check and the tests on every pull request.
- Decision record 0014: `yaml` is the one runtime dependency.
- Decision records 0012 (the judge) and 0013 (the judge and a minimal review enter v0.1).
- README, prior art, the MIT license and the first decision records (0001 to 0011).
- `lth install` puts `lth` in `~/.local/bin`, running the stable copy the read hook runs, or says what to add to the `PATH`; `lth uninstall` removes it. An `lth` there that is not lathe's is left and reported (#115).
- `lth doctor` says whether `lth` is on the `PATH` and which copy it runs (#115).
- `lth install` run from the installed copy is refused and names the checkout to install from (#115).
- Every task asked the user five or six times, though some of what they approved followed from what they had
  already approved (#141). A repo can now set `approvals` to `policy` (`all`, the default, asks for everything as
  before; any other value is refused and `lth doctor` shows which one the repo uses). With `policy`, `lth work close`
  posts the closing summary of a pull request the forge says is merged without a preview, once the scanner and the
  second review leave nothing for the user to weigh, records it and reports it with its URL; and the deliver and
  orchestrate skills run `lth install` from the base after a merge and report it instead of asking. Everything else
  keeps its preview (ADR 0023, which amends ADR 0003).
- A doubt a task could not settle stopped it until the user answered, even when the work could go on (#142). A
  decision in a task's work file is now `[blocking]` (the task stops and waits, as before) or
  `- [queue] <the doubt> — Proposal: <what the task does>`: the task goes on with its proposal, `lth status --wait`
  says it as a milestone and waits for no one, and a `[queue]` line without a proposal still blocks. `lth decisions`
  lists the open queued decisions of every task not done, each with its id, task and proposal. Only lathe answers a
  queued decision, in the task's event log: the pull request's preview names them, its hash covers them and the
  user's OK answers them; `lth decisions --accept <issue> <id>...` records an acceptance and sends nothing to the
  task's session; `lth work send <id> --file <f> --queued <id>` takes a different answer to the task's session,
  records it and sends the task back to building, from delivering too; once the pull request is merged it refuses,
  proposing a follow-up issue with the answer and an acceptance so the task can close. Neither runs from the task's own worktree,
  and the preview also lists every queued decision already answered, with how and when, so an answer recorded
  outside it still reaches the user before the merge. A `[queue]` line the session itself marks answered, or removes, after lathe saw it stays open.
  `lth work close` and `lth work move <id> done` refuse while one is open, naming it. The build, orchestrate and
  deliver skills, and a subagent's brief, say when a doubt is queued and when it blocks.
- lathe knew nothing of how issues depend on each other, so the order of the work lived only in the conversation
  (#147). The tracker adapters now read and write an issue's blockers, parent and children: GitHub through its issue
  dependencies API and sub-issues, with a `Blocked by #N` line in the body where the server has no dependencies API;
  ClickUp through its dependencies, the task's parent and its subtasks (a subtask cannot be made a task again);
  external adapters through `issue.relations`, `issue.block` and `issue.parent`. Issues in another repo are left out.
  `lth issue <n>` shows its blockers, each open or closed, its parent and its children; `lth issue create` takes
  `--blocked-by` and `--parent` into what the preview shows and the user approves; `lth issue block <n> --by <m>`
  (`--remove <m>`) and `lth issue parent <n> --to <m>` (`--remove <m>`) record them directly, and a `Blocked by` line
  goes through the preview. `lth work start` stops before making anything when an open issue blocks the task,
  proposing to stack it on a blocker under way (`--after`), to finish the blocker first or to start it apart
  (`--apart`); blockers that cannot be read are a warning. `lth status` shows each active task's open blockers
  (`--local` reads none). The grill asks what blocks an issue and records it after the agreement.
- The project wiki is kept as Karpathy's LLM wiki (#152). `lth vault init` writes the project's schema, `AGENTS.md`,
  in the vault once and never overwrites it. `lth vault wiki <page> --body-file <f> --summary <line> --source <note>`
  writes a page after its preview: its name a slug, its source a note in `raw/` set as `Sources` with the earlier ones
  moved to `Earlier sources`, its line in `index.md` set and a dated line appended to `log.md`.
  `lth vault source <name> --body-file <f> [--kind research|decision]` adds a source to `raw/Research` or
  `raw/Decisions`, never overwriting. All of it goes through the scanner; with no vault set, each is skipped and said.
- `lth work close --retro-file <f>` adds the task's retro to its note as `## Retro`, shown in the closing preview and
  approved with it (with no summary, as on a read-only tracker, the retro is previewed alone); without it the task
  closes with none, and says so. With `approvals` set to `policy`, the retro goes
  with the closing summary without a preview and the answer names it and its note (ADR 0024).
- `lth vault wiki --approve` and `lth vault source` refuse in a task session; nothing in the vault is written through
  a link.
- The deliver skill writes the retro at close and ingests the note into every wiki page it touches, in one preview
  for all of them, writing only the pages the user approves.
- `lth vault lint` checks the project wiki, reading only: pages with no source, pages `index.md` does not list and
  index lines whose page does not exist, and links that lead to no page and no note in `raw/`, with exit 3 when it
  finds any (#153). Notes in `raw/` no page links are listed apart and do not count. `log.md` is history: its links are
  not checked. With no vault set it is skipped and said; a wiki that is a link is refused.
- `lth vault wiki` drops a page's earlier sources that are no longer in `raw/`, naming them in the preview as
  `droppedSources`, so a broken link on a source line can be fixed.
- The `lth-lint` skill reads the pages `lth vault lint` flags for contradictions and stale claims and proposes every fix
  in one message, each page written through `lth vault wiki` only after the user's OK.
- The grill and build skills answer what the repo does not settle from the wiki's pages first, say which pages they
  used, and propose writing back an answer worth keeping, only with the user's OK. A task session leaves it in its
  decisions, from where the deliver skill proposes it when the task closes.
- The skills put a note's name and a page's index line in single quotes in every `lth vault` command, so an issue title
  with backticks or `$( )` is never run by the shell.
- A feature too large for one pull request had no way to be written down and sliced in lathe (#159, part of #139).
  The grill now raises splitting as an open point and, on the user's yes, hands over to a new skill, `lth-split`:
  it writes the spec as a `## Spec` comment on the parent issue, shows every child in one message (title, labels,
  parent, blockers and body) for one OK, creates each with `lth issue create --parent` and records the blockers
  between them with `lth issue block`. The parent is not built; its children are.
- `lth run <parent>` plans a split feature's children (#160, part of #139), reading only: the open children in
  dependency order, each stacked on the child that blocks it (or the base) with its task's state, refusing a parent with
  no children, a cycle or an open child without criteria. A blocked child stops every child that depends on it, and the
  others go on. `--next` names the child to start and its `lth work start --after` command, or why the run stops.
- `lth-split` gains the run: each child in turn, with the spec as its agreement, built, reviewed, judged and delivered
  onto its stacked branch; the orchestrate skill points to it.
- `lth work start` no longer stops on a blocker whose pull request `lth work close` saw merged, though its issue is
  still open, nor, started `--after` a task, on the tasks in that task's stack.
- `lth work close` retargets the pull requests stacked on a merged task onto its base (#161, part of #139), through the
  forge's new `retarget` operation (GitHub, and `pr.retarget` for a tool adapter), and moves their tasks' base with
  them; one the forge already retargeted is left as it is. A stacked branch behind its new base is said to need a
  rebase, with its command; nothing is rebased or pushed.
- `lth work close <parent>` closes a split parent's task with no pull request once every child is merged (#165): its
  summary through the preview, the issue closed, the task done; with a child still open it refuses, naming it.
  `lth run <parent> --next` answers `done` then.
- `lth work drop <issue> --reason <text>` gives up a task through the user's OK: it goes to done with its reason, never
  as merged; its worktree is removed, its branch deleted only when it has no commits of its own, and the issue is left
  open.
- A split parent's task no longer stops a start for sharing an area.
- `lth pr edit [<issue>] [--title <t>] [--body-file <f>]` changes an open pull request's title and description: through
  the scanner and a preview of the exact text, then with its approved hash. What is not given stays as the forge has it,
  and lathe's Risk section is made again from what the pull request carries. A merged or closed one is refused. A tool
  adapter needs `pr.edit`, and gives the text it has now as `title` and `body` in `pr.view`.
- `lth pr create` on an open pull request says when its title or description differs from the one given (`textDiffers`),
  with the `lth pr edit` that changes it.
- Closing a task records what became of each review finding in its event log: fixed, false (refuted by the verifier
  or declined), intentional (a decision the user answered), irrelevant (a note delivered as it was) or parked (a
  blocker delivered at the user's word). Each review and judge round records how long it took.
- `lth metrics <issue>` gives each lens's and the judge's time and the count per outcome; `lth metrics` totals them
  over the closed tasks, with the false-positive rate.
- A reviewer may quote a line the change deletes, with `"deleted": true` and its line where the change starts: the
  quote is checked against the lines the diff deletes, is the change's own, and a blocker on it, confirmed by the
  verifier, blocks. So a change that only deletes a check can be blocked.
- `lth status --wait` reports an answer a task session in a tmux window leaves unread: at once when its window is gone, and after 10 minutes with its task quiet when it is open and not waiting (#210).
- The orchestrate skill keeps `lth status --wait` running while any task is open, and a task session in a window ends every turn on `lth work wait` (#210).
- `lth status --wait` reports a delivered task's pull request once it is merged (`merged`), or closed without a merge (`closed`), asking the forge at most once a minute; a forge that does not answer is a warning (#212).
- The orchestrate and deliver skills close a task from its `merged` wait, without waiting for the user to say so (#212).
- `scripts/install.sh` installs lathe from a clone of a release: it checks for git, Node 24 or later and npm, installs the dependencies and runs the clone's `lth install`, writing nothing outside `$HOME` (#219).
- `lth version` names the version that runs, its commit and folder, and the checkout or clone it was installed from (#219).
- `lth update` moves the installer's clone to the latest release, or `--to` one (down included), after a preview with the changelog in between; it refuses a clone with local changes, one on neither a release nor `main`, and a lathe installed from a development checkout (#219).
- `lth uninstall` also removes the installer's clone, never a checkout of the user's (#219).
- A git guard in the hook `lth install` sets up: it refuses the agent's own commit or push on the base branch, a force push without a lease, `gh pr merge` and `git add --force`, each with the reason and what to run instead; it holds only in repos with a lathe config, and what it cannot read goes through (ADR 0029, #220).
- `lth doctor` asks the installed hook whether it guards git; run `lth install` again to get the guard (#220).
- A session that starts, resumes, is cleared or compacts in an open task's checkout is told the task's state, criteria, next step, open decisions and inbox, through a session-start hook `lth install` adds and `lth uninstall` removes; the inbox it shows is marked read. It fails open, reads no tracker, and `lth doctor` says whether it answers (#221).
- `lth work start --worktree` reports what the repo's `worktree.setup` came to in the new worktree (`setup`: its command, exit code, whether it ran out of time, and its log), and keeps its output in the task's `setup.log`. The limit is `worktree.setup_timeout` in seconds, 600 by default; at the limit the setup is stopped with everything it started, and the worktree stays (#222).
- `lth setup detect` proposes `worktree.setup` from the repo's tracked lockfile (npm, pnpm, Yarn or Bun), and the setup skill brings it to the user; the orchestrate skill no longer installs a worktree's dependencies by hand (#222).
- `lth doctor` notes the `type/*` labels lathe uses that the tracker lacks, and a repo with no `area/*` label; `lth setup labels` lists those missing and `--create` creates exactly them, on GitHub as labels and on ClickUp as tags of the list's space. The setup skill proposes it and runs it only on the user's OK. An external adapter creates them with the `repo.label.create` operation; one without it says so. `type/*` and `area/*` labels now count in any letter case (#224).
- `lth pr create` follows the repo's pull request template (`.github/pull_request_template.md`, or `PULL_REQUEST_TEMPLATE.md` at the root or in `docs/`): it gives it in the preview and checks its headings instead of lathe's sections, with `Closes #N` and Risk kept, and `lth pr edit` holds a new description to it too. A folder of several templates uses none, and the preview says so (#226).
- `lth pr create` proposes reviewers in its preview, each with where they come from (CODEOWNERS, the repo's `pr.reviewers`, who reviewed recent pull requests on the same files), never the user. lathe asks only those given with `--reviewer <login>` in the approved command, and nobody for a draft; the preview says that GitHub itself asks the CODEOWNERS once a pull request is ready (#226).
- `pr.draft` says whether the deliver skill proposes a draft, and `lth pr ready [<issue>] [--reviewer <login>]...` makes a draft ready for review and asks its reviewers, after its preview. It refuses a draft whose commit is not the one the review and the judge passed on. A tool adapter needs `pr.ready` and `pr.reviewers` for it, and may give `draft` in `pr.view` and `pr.reviews` (#226).
- `compact.window`, a user setting of at least 100000 tokens, sets when the agent compacts: `lth install` writes it into the agent's settings only when it is set, and takes back only its own value, putting the user's back, once it is unset or at `lth uninstall` (#241, ADR 0032).
- While a task is building, an automatic compaction is held up to `compact.hold_max` as `compact.mid_task` says: `ask` (the default) holds it and has the agent ask the user once per task, `defer` holds it without asking, `auto` lets it go. It holds only with both `compact.window` and `compact.hold_max` set, the ceiling above the window and below the model's context limit. A task session never asks. The hold shows in `lth resume`, in a session's start and in `lth status --wait`, and goes once the session compacts; every step fails open, and `lth doctor` says when nothing can be held (#242, ADR 0032).

### Changed

- Work runs in one of three ways (ADR 0020, superseding ADR 0019's tasks in parallel): one task in one session, a
  split feature run in order with stacked pull requests, and tasks in parallel each in a session of its own. With
  `session.launcher` unset, `lth work open` now opens a tmux window inside tmux and a background session outside
  it; a subagent stays available with `--launcher subagent` (#136).
- The build skill ran the judge before the review, so every commit a review finding asked for made its verdict stale
  and the judge ran again (#133). It now runs both lenses until they pass on the same commit, then the judge once,
  on the commit that goes to the pull request; a criterion not met is fixed, then both lenses and the judge run
  again. The hint `lth review` gives after findings, the judge's hints for a criterion not met, the CI fix loops of
  the build and deliver skills, the orchestrate skill and the task session's brief say the same order, and
  `lth pr create` and `lth work report` check the lenses before the judge, so they ask for them in that order.
- Tasks in parallel are built by subagents of the orchestrating session, and one task alone in that session
  without a worktree (#128, ADR 0019, which amends ADR 0018). `lth work open <id> --launcher subagent`, now the
  default launcher, starts nothing: it gives the brief the agent's adapter writes (the task's worktree, running
  every command and git there, the build skill, asking nothing, handing back a status, leaving no process running)
  and records the opening; the orchestrating session starts the subagent with it. `lth status` shows each open
  task's launcher. `lth work done` lists, on Linux, what still runs inside the task's worktree (pid, command, and
  whether the agent's session running it started it) and keeps the worktree while anything does; `--stop` stops what
  that session started (a subagent's leftovers, orphaned or not), and anything else is the user's to stop. The orchestrate skill checks each hand-back with lth before acting on it, and
  continues a subagent with a message for an answer, a rebase or a stale report.
- The user talks only to the orchestrating session (#117, ADR 0018, which amends ADR 0017). The grill runs there,
  before a task's session is opened, and a task's session asks the user nothing: questions, blocks and what it wants
  published go to its work file's `## Decisions`. `lth work open` uses the background launcher by default (tmux stays
  an option for watching a task), run, in the background or in tmux, with the permission mode of the new user setting
  `session.permissions` (`auto` when unset), which `lth doctor` notes. `lth work send` reopens a background session that has ended continuing its
  conversation, and says `delivered: true` only when a session waits for the message or was opened again to read it;
  otherwise `delivered: false` with why it was left in the inbox (`lth work wait` marks its session as waiting). At
  built, the report carries the work file's `## Summary` and `## Pull request` draft (it is refused without them),
  `lth status --wait` returns them with the `built` wait, and `lth work report <id>` reads them from the main checkout.
- The README's status says lathe is in daily use (an issue from GitHub or ClickUp through grill, build and deliver
  with Claude Code; v0.1 still open) instead of "design"; AGENTS.md points at it instead of keeping its own copy.
- The tests of `judge`, `review` and `deliver` call the commands' functions in-process, on a task state prepared
  with an in-memory tracker and forge (`test/harness.ts`), instead of running `lth` for every step; each file keeps
  one whole cycle through `lth`. Duplicated tests and assertions on a message's wording alone are gone, and the
  three files take about 50 s instead of about 255 s. `docs/testing.md` says what deserves a test and at which
  level, and the build skill points to it.
- The other tests that ran `lth` for logic (worktrees, git facts, tasks, publishing, issue actions, repo ids and
  config, the read and outbound hooks, commit messages, install) call it in-process the same way; `lth` stays for
  one cycle per tracker and for what only a process shows (parsing, exit codes, the hook's protocol and failing
  closed, the environment). The hook's answer to one call (`preTool`) and the screening of `lth issue`
  (`screenedIssue`) became functions of their own for it, with no change of behaviour. `npm test` takes about 33 s
  instead of about 54 s, and no test asks github.com over ssh any more.
- CI's actions run on Node 24 (`actions/checkout` and `actions/setup-node` v7), so the jobs no longer warn that
  Node 20 is deprecated, and a new push to a pull request cancels the CI run it replaces; runs on `main` always
  finish.
- v0.1's goal is now lathe as the harness for daily work (ADR 0016): complete GitHub and ClickUp trackers, a
  knowledge vault and a minimal orchestrator move into v0.1, and it is done at a second handover.
- The pull request format is named lathe's pull request shape, in `lth help` and in the code, instead of ai-rig's.
- The grill skill moves the task to `aligned` once the agreement is published, and only from `new`: it
  reads the task first. A task not started yet gets the user told to start it first; a blocked task is
  left to the user to unblock; a task already aligned or further on is left where it is.
- TypeScript is pinned to 6.0 for the type check, until `typescript-eslint` supports TypeScript 7.
- The review lenses a change needs come from its risk tier, computed from the same files as the pull request's Risk
  section (#137): none for documentation only, code for tier 1, code and security for tier 2. `lth review <id>`
  without `--lens` gives the tier, why and the lenses it asks for, each with where it stands on HEAD, and runs none;
  `lth pr create` and `lth work report` require exactly those lenses on the same HEAD, and the judge runs on every
  tier. A lens the tier does not ask for may still run: no gate needs it, and its decisions still reach the preview.
  The build and deliver skills run the lenses the tier names.
- `lth doctor` warns when a repo sets no `risk.tier2`: without it no change is tier 2, and none gets the security
  lens.
- A lens the tier does not ask for never blocks a pull request, but its open findings are shown in the preview,
  beside its declines and decisions, and the user's OK covers them.
- A `risk.tier2` glob now reaches hidden files and folders: `**` takes `.github/workflows` to tier 2.
- `lth pr create` takes the tier from the files the forge says the pull request changes, through the forge's new
  `changedFiles` operation (GitHub's compare, and `pr.files` for a tool adapter), never from local history; when the
  forge cannot say, every lens is needed and the preview says so. `lth review` and `lth work report` give their tier
  as an estimate from the checkout, to guide the build.
- A task keeps the repo's `risk.tier2` from when it started, and is held to the union of that and the current one;
  a change during the task is named in the pull request's preview.
- A task session can no longer set lathe's config (`lth config set`, with or without `--user`): the config steers
  every gate, `risk.tier2` included; it runs from the main checkout.
- Agent instructions and CI configuration are never documentation: `AGENTS.md`, `.github/**` and the agent's own
  instruction files, which its adapter names (Claude Code: `CLAUDE.md`, `CLAUDE.local.md`, `.claude/**`), are at
  least tier 1.
- lathe's git calls ignore replace refs (`git replace`) and grafts, which could show it another history than the one it names.
- The review lenses read the diff from the base's last commit as the forge has it, the base the pull request's
  gate counts from; with no forge answer they read this checkout's base, and the review says it is an estimate.
- The gate refuses a lens whose diff started elsewhere than the pull request, by the forge's base; a forge that
  lists no file cannot say; adopting an open pull request shows a `risk.tier2` changed during the task, and files
  the forge could not list; `lth review` says when a lens passed on an estimated base.
- The gate needs the forge's base commit: without it nothing opens (fail closed), and the refusal says to retry or
  to add `pr.compare` (and `pr.files`) to a tool adapter; a base commit not fetched asks only for a fetch. A review
  read from an estimated base never satisfies the gate. The tier lowers the lenses only when the forge also gives
  the files: without them both lenses are needed and the preview says so. A risk warning approved for an open pull
  request asks nothing again on its next commit.
- The lenses' diff shows every line as committed: no `.gitattributes`, text conversion or external diff driver
  hides any.
- `lth review` and `lth work report` name both lenses when the forge does not say its base, as the pull request's
  gate will.
- The lenses' diff shows a submodule bump whatever `diff.ignoreSubmodules` says, and the lenses take the pull
  request's base as the gate does, following a merged parent only when the base is a task's branch.
- A lens whose forge base commit is not fetched says to fetch it, and reads no estimate; `lth review` says so too.
- Agent instruction files are matched whatever their case, `AGENTS.override.md` included, and the files of a change
  list a submodule bump whatever `diff.ignoreSubmodules` says.
- Only Markdown files and `docs/` count as documentation: an `.mdx` file, which compiles to code that runs, is at
  least tier 1, and so is reStructuredText.
- Two pull requests built in parallel always conflicted in `CHANGELOG.md`, where every change added its entry under
  `Unreleased`, so the second needed a rebase and its review and judge ran again (#144). A change now writes its entry
  as `changes/<issue>.md`, its first line the section (`Added`, `Changed`, `Fixed`, `Removed` or `Security`), the rest
  its entries; `npm run changelog -- <version>` gathers the fragments under that version, by section, after what
  `Unreleased` held, and removes them, refusing a fragment with an unknown section or no entry and changing nothing
  when there are none. CI fails a pull request that changes `CHANGELOG.md` unless its branch is `release/*`, and
  AGENTS.md asks for a fragment (ADR 0022, which amends ADR 0011).
- The largest files are split by topic into files sharing a name prefix (#166): `src/deliver.ts` into
  `deliver-push.ts`, `deliver-pr.ts`, `deliver-ci.ts` and `deliver-close.ts`; `src/orchestrate.ts` into
  `orchestrate-wait.ts`, `orchestrate-send.ts` and `orchestrate-publish.ts`; `src/publish.ts` into `publish.ts`,
  `publish-comment.ts`, `publish-issue.ts` and `publish-edit.ts`; and the deliver, orchestrate, worktree and judge tests
  the same way. Code is only moved. The lint now fails on a file over 800 lines, and AGENTS.md says how files are
  grouped.
- The review ends in at most three rounds per task, every lens's together, and nothing starts the count again; a lens is not run again on a commit it already reviewed with nothing new (ADR 0025).
- Only a blocker stops a task: a should-fix, a nit or a question goes to the pull request's preview as a note.
- A blocker left after the third round parks the task: `lth work move <issue> <state> --way deliver|fix` previews the user's way on (deliver with the blocker as a note, or one focused fix reviewed on its own diff), or the task is dropped.
- The skills and lathe's hints never ask the agent to show the user a hash.
- The reviewer is told the four severities, an 80% bar and the false positives to skip, and is given the decisions the user answered and the findings the author declined; a finding that repeats one without new evidence is dropped.
- The security lens sets aside a finding that matches one of its numbered exclusions, naming it in the review.
- Each finding carries its bug class, and one with the same file, class and title as an earlier finding is marked as a repeat.
- `lth review <issue> --all` runs the lenses the tier asks for at once, on the same commit, in one round.
- The same defect raised by both lenses is one finding, and a blocker with no place in the code or no failure scenario is a question.
- A finding on lines the change does not add is a note, never a blocker.
- Each blocker is verified apart by a reviewer told to prove it false: only a confirmed one blocks, a refuted one is listed with its reason, an unproven one is a question.
- The judge gives one verdict per change: after a clean rebase, or a commit that touches only tests, the earlier
  verdict holds once `lth test` records a green run on the new commit. `lth pr create` and a task session's report
  take it, and `lth judge` answers with it at once, with no new round (ADR 0026).
- The lenses' merge never takes a blocker away (ADR 0027): two blockers of the code and security lenses that look like
  one defect are linked, each naming the other, and both stay open; `lth review <id> --all` shows them together. Notes
  and decisions are still merged.
- A passing lens's `waiting` names no decision the merge took away, and `lth metrics` counts a finding settled as
  merged with the outcome of the finding it went into.
- A quote that differs from the file only in spaces or line breaks, over any number of lines, passes the quote check.
- `lth work done` waits for the session of the task's tmux window to end before it looks for what still runs, names it as the task's if it does not, and ends it with `--stop`; a pane or a process of the user's is never stopped (#207).
- A task's window opened before this version is closed only when it has a single pane; with more, `lth work done` names it for the user to close and keeps the worktree (#207).
- On a `built` wait with a fresh report, the orchestrating session prepares the delivery without waiting for the user's word: it pushes, tests a branch behind its base on a merge with it, and brings the pull request's preview, opened only on the user's OK; a conflict, a red suite or a branch that needs `--force` goes to the user instead (#211).

### Fixed

- A review lens returned its findings one or two at a time, so each fix made both lenses run again and the next round
  found the next one, and a decision already waiting for the user was raised again in every round under a new id
  (#132). The reviewer is now asked for every finding of its lens in one round, ordered by severity, and a round's
  findings are numbered P1 first. It is given the decisions already open for the task, from either lens, as
  `raised`; one the reviewer names in `repeats` keeps its id and is carried, while another decision on the same code
  is one of its own. A round whose only findings are carried decisions passes clean, using no round and never
  blocking, and every answer of `lth review` names the decisions that wait for the user, also in a round with
  defects to fix (in `waiting`, when the round is clean).
- `lth work done` stopped a task's background session only while its leader ran: once the agent had ended, what it
  had started in its group (a dev server, a watcher) kept running in a worktree about to be removed (#108). On Linux
  it now stops the members of the session's group that still run inside the worktree, SIGTERM then SIGKILL, and
  leaves any running elsewhere; `session` says how many it stopped, and the `session-closed` event records their
  pids. Elsewhere the members are not checked, and `session` says so.
- A task's background session could end without building its task or handing anything over, and nothing told the
  user (#121): its first message was only `lth resume <id>`. A session opened by `lth work open` (background or tmux)
  now starts with a message the agent's adapter builds: resume the task, build it with the build skill, and no one is
  attached, so it asks nothing and hands over as the skill says. A background session that ends with its task neither
  built with a fresh report nor blocked, and with no open decision, preview or unread message, is returned once by
  `lth status --wait` as `stalled`, naming its log, with the notification; the orchestrate skill says to tell the user
  and take what they decide back with `lth work send`. Once the task is delivering or in review, only a session opened
  again after that move counts.
- A criterion wrapped over several lines reached the work file, the judge and the light pass cut at its first line,
  and criteria the user reworded in their agreement were not used: the user's own issues took them from the issue's
  body only (#113). A line that continues a criterion is now part of it (an empty line, a list item or a heading ends
  it), for GitHub and ClickUp; the user's latest agreement comment with a `## Criteria` section wins over the issue's
  body, as it already did for issues written by others; and `lth work move <id> aligned` writes those criteria into
  the work file.
- The read hook ran the `bin/lth.js` of the checkout `lth install` ran from, so a change there that did not load
  (a syntax error in any module) blocked every agent session on the machine, in every repo, until it was fixed by
  hand (#111). `lth install` now copies the checkout's committed HEAD (`bin/`, `src/`, `package.json` and the runtime
  dependency) to `~/.local/share/lth/runtime/<commit>/` and points the hook there; uncommitted edits never reach it,
  and a dirty checkout is said. Its answer names the commit (`hook`); `lth doctor` notes when it differs from the
  checkout's HEAD and to run `lth install` again. The current and the previous copy are kept, `lth uninstall` removes
  them. A copy whose hook does not load, or whose pinned dependency differs from what is installed, is refused and the
  copy in use stays; one install or uninstall runs at a time. The hook still fails closed on its own copy (ADR 0003).
- A vault setting lathe cannot use read as no vault, and the close answered a bare `note: none` (#107). Now
  `lth config --user set vault` refuses an empty folder or one that is not absolute after `~` is expanded, and
  `lth config set vault.project` refuses an empty name, `.`, `..`, or one with `/` or `\`, each saying why; one rule
  decides what is set and what is read. Such a value already in a settings file is named with its reason in
  `lth work close`'s note (`not written`) and as `vault` in `lth resume`; a setting that is missing is still no vault,
  silently.
- A `.claude/` folder a judge or review run created was removed whole and only named, whatever it held: a planted
  `.claude/settings.json` next to the sandbox's scratch went unnoticed. Now only the sandbox's own scratch
  (`.cc-writes/`, named by the agent's adapter) is its; anything else in a folder the run created counts as a write
  (the verdict or review is thrown away and the event names the files), and the folder is still removed.

- `lth pr create` adopted an open pull request (opened by hand, or open before a CI fix) without the judge's and the
  review's gates and without a preview. It now adopts it only when the verdict and both lenses are fresh on HEAD, and
  what they gave since the pull request opened (criteria not verified, decisions, declined findings) goes through a
  preview and its approved hash first; with nothing new, it is adopted as it is.
- The agent's own folder that its sandbox writes in the checkout (`.claude/.cc-writes/` for Claude Code) stayed there
  after `lth judge` or `lth review`. One the run created is now removed, recorded in the task's events and named in the
  verdict or review (`removed`); one that was there before is never touched.
- Unblocking a task after the judge or the review gave up no longer gives them three rounds again by itself. The move
  keeps the round counts and shows what they found with a hash; only `lth work move <issue> <state> --approve <hash>`,
  after the user's OK, starts the counts again. Without it, the next round that does not converge blocks the task at
  once and says why. A passing verdict still starts the judge's count again.
- A process the judge or the reviewer left running in the background, or one still running when it ran out of time,
  could write in the checkout after lth compared it. The agent now runs in a process group of its own, stopped whole
  when it exits or times out, before the checkout is compared, and within the same time limit.
- The Risk section of a pull request repeated a file's path as its area (`` `src/cli.ts`: `src/cli.ts` ``). Files at
  the top of the repo now share one `(root)` line, and a file directly in a folder goes under that folder; deeper
  files keep their area.
- GitHub's adapter put a label or branch name in a request's path as is: a name `.` or `..` would be resolved by the
  URL, so removing a label named `..` would become a request on the issue itself (as fixed for ClickUp). Such names
  are refused before any request, and so is a repo whose owner or name is one.
- The test of a push with more commits than the scanner reads failed on a slow runner: its 200 commits took more than
  the scan's 6 s, so it logged a failed scan instead of a partial one. Tests in-process may now give the scan more
  time (never less, and nothing in the environment can); real pushes keep the 6 s.
- CI took 10 to 15 minutes per pull request: the runner of a private repo has 2 CPUs, where `node --test` runs one
  file at a time, and most tests ran `lth` as a process. With the suite in-process (below), CI is one job, `test`,
  the check branch protection requires: install, type check, lint and the suite (`npm run test:ci`, four files at
  once), on every pull request, documentation-only ones included. The local `npm test` keeps node's own level.
- The group runner behind `lth test` and the inspect step installed its signal handlers only after it had started the
  command's group, so a signal that came as soon as the group started (Ctrl-C on a loaded machine) stopped the runner
  alone and left the command running. The handlers now come first. Its tests signal the runner while it still waits
  on its input, and once the command has written a ready file instead of after a fixed pause, which failed now and
  then under load; the late write is checked once the command no longer runs (#127).
- A blocker the user chose to deliver, or its repeat, is a note in every later round and never parks the task again.
- A diff git cannot give, or an empty one, is refused before the reviewer runs; a diff over 1 MB reaches it as the
  files to read, and so does the diff since a lens last looked past the third round.
- Two lenses ending in either order leave the task's round at the higher one.
- The preview lists a question of a lens the tier does not ask for as a note.
- Only the user's answer lets a lens run again on an unchanged commit; a publication's result or a CI message does not.
- Two lenses run at once no longer take each other's sandbox scratch for a change to the checkout.
- `lth review <id> --all` refuses a decline of no lens of the tier and `--lens` with it, and its answer names only the
  blockers the merge left open.
- The judge's change hash keeps the line where each hunk starts in the base, so a commit that moves one of the task's
  lines to another place with the same context needs the judge again; a rebase onto a base that added or removed
  lines above the task's changes in a file needs it too.
- The function text git prints after a hunk's header no longer counts, so a clean rebase onto a base that changed it
  keeps the verdict.
- A bare carriage return inside a line the task adds no longer hides the rest of that line from the hash.
- A finding is the repeat of another, open or settled, of either lens, only on the same code (the same file and text,
  within five lines), whatever id the reviewer names in `repeats`: a different defect named so reaches the user.
- A decision on the same code as one the user answered reaches them when it asks something else; one naming an answered
  queued decision does when it brings a scenario.
- A named repeat of the other lens's settled finding is dropped whatever else was settled on that code, and a finding on
  the same code and class as the other lens's is marked as its repeat.
- lth marks a blocker as the repeat of one the user delivered only on the same code.
- The reviewer is given the user's whole answer to a queued decision, every line of it.
- A blocker the verifier refuted is kept, with its reason, from round to round: the pull request's preview lists it,
  the next reviewer is told of it among what is decided, and one raised again as it was is set aside.
- The preview lists the refuted findings of a lens the tier does not ask for, as it does its unproven ones.
- A question with no place in the code, raised again by either lens, is a repeat of the earlier one, not a new
  finding.
- Dropping a task records each finding's outcome, as closing it does.
- The two lenses' findings are merged by the defect: the same file and class within five lines, with titles or
  scenarios that say the same, so two defects of one class close together are both kept.
- The merge weighs every finding of the same defect, the most severe first, so a note listed first never hides the
  blocker after it. The less severe goes whether it was raised this round or carried; a carried one that goes is
  settled as merged in its history, and holds back no other finding of its lens. A blocker never goes into a note or
  into one the user delivered.
- A quote that differs from the file only in spaces or line breaks counts as on the lines the change adds.
- No answer of `lth review <id> --all`, in `ran` or outside it, names a blocker the merge took away; a lens that parked
  the task on a blocker the merge took away says so.
- `lth review <id> --all` refuses a decline with no reason, or of a decision or a question, before any lens runs and uses a round.
- Two lenses removing the same agent folder at once: the one that finds it already gone takes it as the other's
  clean-up, not as a change of its own.
- A run that overlapped another only when it started no longer takes the sandbox's scratch for its change.
- A review and the judge run under a uid with no entry in the user database.
- A quote of a line the change deletes is checked against a diff read as the reviewer's is: renames found whatever
  the user's `diff.renames`, so a line that only moved in a renamed file is not taken as deleted, and a line deleted
  from a renamed file is found under its old path or its new one; and no `diff.interHunkContext` the user set shifts
  a deleted line's number.
- The tests that open a background session read its log as soon as the file existed, before its first line was
  written, and failed now and then under load. They now wait for the whole line, and say so when none comes in
  time (#202).
- `lth vault wiki --source` refused a note whose title ends in `.md` when named as its wiki link and `lth vault lint`
  name it (#206): `12 - Rewrite AGENTS.md` for `12 - Rewrite AGENTS.md.md`. It now finds the note by the lint's own
  rule: the name as written first, then without its `.md`, in any case. With a note named each way, the source is the
  one the link leads to. A note in a hidden folder of `raw/`, which no link leads to, is no longer a source.
- The git guard counts a switch of branch as done only when `&&` joins it to what follows: after `;`, `|`, `||` or a new line the switch may have failed, so a commit or push that could land on the base branch is refused (#234).
- The git guard reads `-qb`, `-qc`, `--create=<branch>` and a branch created earlier in the same command as switches, and lets `git push -n`, `git add -f --dry-run` and `--help` forms through (#234).
- The git guard and the outbound scanner follow a `cd` or `git -C` to `~` or a `~/` path, read a command split over lines with `\`, and leave redirections (`2>&1`, `&> log`) out of its words (#234).
