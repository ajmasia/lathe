# Getting started

lathe takes an issue to a merged pull request with a coding agent, through its skills. You talk to the agent; it
runs `lth` for everything that must not depend on its judgement. This page follows one issue, then several at once.
It assumes lathe is installed ([Install](install.md)).

## Talk as usual

In a repo set up for lathe, ask in your own words, in English or Spanish: "start 42", "build 42", "split 40", "start 41, 42
and 43 in parallel", "open the PR of 42", "42 is merged". lathe tells the agent which skill each kind of work goes through,
and the agent names the skill before it starts ("→ lth-grill: aligning #42 with you"), so a wrong pick shows at once. To
force a skill, type its name after `/`: `/lth-grill 42`. The gates are the same either way
([ADR 0041](decisions/0041-plain-requests-are-routed-to-skills.md)).

## Set a repo up, once

In the repo, ask the agent to set it up: the `lth-setup` skill runs `lth setup detect`, proposes the tracker, the
forge, the base branch, the test, lint and type-check commands, the worktree's setup command and the local environment, and saves what you
confirm with `lth config set`, outside the repo, or, for a project with a wiki, in the settings its team shares
([Configuration](configuration.md#shared-with-the-team)). In a clone of a project that shares them already there is little left to
set: `lth config accept` shows its commands, and they run once you accept them. It then proposes the labels
lathe uses that the tracker lacks, `type/feature`, `type/bug` and `type/docs`, and creates them with
`lth setup labels --create` on your OK. Create an `area/*` label per component in the tracker yourself: they let
lathe warn about tasks that overlap.

When the repo has no instructions for coding agents, setup offers them: an `AGENTS.md` written from the repo (what the
project is, its commands, its layout and its conventions), which is enough without lathe, and a `CLAUDE.md` that only
imports it. You see both texts, and on your yes `lth setup instructions` leaves them on the branch
`docs/agent-instructions`, ready for a pull request. A repo that has either file keeps it as it is and is offered
nothing. In a repo already set up, ask for them: "give this repo its agent instructions".

**A project set up with an older lathe.** Ask the agent to "bring this project up to date with lathe". `lth setup upgrade`
asks where its wiki lives (in the repo, where it is now, or in another folder) and which settings your team shares, and
shows every file and setting before it does anything. Into the repo it takes two runs: the first leaves the wiki on the
branch `chore/project-wiki`, and your old one stays in use; once you merge its pull request, the second uses the new
place and takes out of your settings the values the team now shares. If you changed that pull request before merging it, delete its branch first. When the repo already has a colleague's
wiki and yours has pages it lacks, it stops: lathe never mixes two. It removes no file: it says what you may remove
([The knowledge vault](vault.md#where-it-lives), [ADR 0050](decisions/0050-an-existing-project-is-brought-up-to-date-in-steps.md)).

Then run `lth doctor`: it says whether lathe can run here and what is still missing, such as `risk.tier2`, the paths
whose changes get the security review.

## From an issue to a merged pull request

1. **Grill.** Bring the agent an issue. The `lth-grill` skill reads it with `lth issue <n>`, where text written by
   other people arrives as a summary with anything that reads like an instruction flagged ([Security](security.md)),
   and asks you one round of questions, each with a proposal. What you agree is published on the issue as its
   agreement, after a preview of the exact text. A feature too large for one pull request is split instead: the
   `lth-split` skill writes its spec and child issues, and `lth run <parent>` takes them one by one.
2. **Build.** `lth work start <n>` gives the task its branch and its work file, outside the repo. The `lth-build`
   skill builds it tests first, criterion by criterion, with evidence, and runs the suite with `lth test <n>`.
3. **Review and judge.** `lth review <n>` gives the change's risk tier and the review lenses it needs: none for
   documentation only, code for the rest, code and security for paths in `risk.tier2`; and `ui`, whatever the tier,
   when the change touches the interface (`ui.paths`): it reads the flows `lth check` walked in the running app, and
   says so to you when there is none. Each lens runs in a clean context; its technical findings are fixed, and its decisions wait for you. Then `lth judge <n>` gives a verdict
   per criterion, met, not met or unverifiable, backed by a quote from the code or a test it ran again.
4. **Deliver.** The `lth-deliver` skill pushes through the scanner (`lth work push`), opens the pull request with
   `lth pr create` after you approve its exact title and description, and follows its CI with `lth pr checks`.
5. **Merge and close.** You merge; lathe never does. Tell the agent, and it closes the task with
   `lth work close <n>`, its closing summary through a preview.

Every comment, issue, pull request and closing note goes the same way: the agent shows you the exact text, and only
your OK publishes it. A push is scanned, and you see it in the pull request. A task's
state, criteria, evidence and next step are in `lth resume <n>`, in any session, also after a compaction.

## Several tasks at once

The `lth-orchestrate` skill runs one orchestrating session in the repo's main checkout: the only session you talk
to. It grills each task with you, then starts it in its own worktree and agent session with
`lth work start <n> --worktree` and `lth work open <n>` (a tmux window inside tmux, a background session outside).
While they build, it waits on `lth status --wait`, brings you every question and preview, takes your answers back
with `lth work send`, and delivers each task once it is built. `lth status` shows every task at a glance: its
state, worktree, pull request, CI and whether it waits for you. At most `tasks.max` tasks run at once, three by
default; two open tasks that share an `area/*` label are flagged, so you can stack or keep them apart.

A tool that makes the worktrees and runs the agents itself (Orca, T3 Code, Herdr) keeps doing so: inside its worktree,
on a branch of its own, `lth work start <n> --here` takes both for the task, and `lth work open <n>` gives the text to
start the session with in the tool. lathe opens nothing there, and `lth work done <n>` leaves the worktree for you to
remove in the tool. An answer waits in the task's inbox: any prompt you give that session tells it to read it, and
`lth status --wait` says when one has been left unread. [Parallel work](parallel.md) has the detail: each launcher,
tmux, notifications, permissions and the traps.

## Handing a task over

A task can go on on another machine, yours or a colleague's ([ADR 0047](decisions/0047-others-agreements-and-handovers.md)):

1. `lth work handover <n>` shows you what it would publish on the issue: the criteria with their evidence, the decisions,
   the next step, the branch and its commit. On your OK it pushes the branch and posts it. From then on the task is not
   built on this machine.
2. On the other machine, in a clone of the repo that lathe is set up in, `lth work take <n>` (`--worktree` for a worktree
   of its own) shows the handover and the agreement with who wrote each. On your OK the task is there, in building, with its
   branch, criteria, decisions and next step. The evidence comes as the other machine's: the suite, the review and the
   judge run again. If you turn that handover down, `lth work take <n> <comment>` takes up an earlier one from those listed.
3. To go on here again, `lth work take <n>` takes it back. Nothing tells lathe whether someone took it up meanwhile: ask
   them first. If they handed it over again, you get what they left. If they finish it instead, `lth work drop <n>`
   ends it here.

A colleague's agreement on a task you already have counts after `lth work accept <n>` and your OK; `lth work accept <n>
<comment> --reject` stops counting it.

## Day to day

- `lth resume [<n>]`: where a task stands and what comes next.
- `lth env up`, `lth env status`, `lth env down` and `lth env reset`: the repo's app on this machine, in the task's
  checkout, from its `env.*` settings ([Configuration](configuration.md)).
- `lth capture <n> <path> --name <what-it-shows>`: a screenshot of a page of that running app, kept in the task's
  folder, 1280 px wide and light unless `--width <px>` (320 to 3840) and `--scheme light|dark` say otherwise. It needs Playwright on this machine: `npm install -g playwright && playwright install chromium`.
  `lth pr create` and `lth pr edit` show you each one in the preview, then upload them as attachments of the pull
  request (`gh` 2.99 or later, not on an Enterprise Server). A change to the interface (`ui.paths`) opens none without them.
- `lth check <n> --flow <file>`: walks a flow in that running app and records its steps, screenshots, console errors and
  failed requests in the task's folder and evidence. A flow is a short YAML file of steps, never a script
  ([ADR 0038](decisions/0038-flows-walked-in-the-browser.md)); its `view` step sets the width and colour scheme from
  there on. It needs Playwright too, and in a worktree `{port}` in `env.url`: `lth env up` gives the task its port.
- `lth decisions`: the decisions queued by every open task, to answer together.
- `lth metrics [<n>]`: time in each state, review and judge rounds, CI waits and what became of each finding.
- `lth doctor`: lathe's health on this machine, and whether this repo is ready.
