# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). Entries are derived from Conventional Commits.

## [Unreleased]

### Fixed

- The group runner behind `lth test` and the inspect step installed its signal handlers only after it had started the
  command's group, so a signal that came as soon as the group started (Ctrl-C on a loaded machine) stopped the
  runner alone and left the command running (#127). The handlers now come first. Its tests signal the runner while it
  still waits on its input, and once the command has written a ready file instead of after a fixed pause, which
  failed now and then under load; the late write is checked once the command's group is gone.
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

### Changed

- The pull request format is named lathe's pull request shape, in `lth help` and in the code, instead of ai-rig's.
- The grill skill moves the task to `aligned` once the agreement is published, and only from `new`: it
  reads the task first. A task not started yet gets the user told to start it first; a blocked task is
  left to the user to unblock; a task already aligned or further on is left where it is.
- TypeScript is pinned to 6.0 for the type check, until `typescript-eslint` supports TypeScript 7.
