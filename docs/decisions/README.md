# Decisions

Architecture decision records: one file per decision, numbered, never rewritten once accepted. A
decision that changes an earlier one is a new record that says which one it supersedes.

Each record has a status line, the context that forced the decision, the decision and its
consequences.

| # | Decision |
|---|---|
| [0001](0001-built-with-ai-rig.md) | lathe is built with ai-rig until it can build itself |
| [0002](0002-nothing-in-the-repo.md) | Nothing in the repo by default (what a project may choose to keep in it added by 0043; the settings folder amended by 0044) |
| [0003](0003-security-model.md) | Security against accidents: four small pieces (preview amended by 0023; amended by 0029: a git guard; text by others the user accepts, by 0047; credential files the user allows, by 0051) |
| [0004](0004-external-systems.md) | Writes to external systems go through the CLI's API calls |
| [0005](0005-dynamic-tools.md) | Dynamic tools: declarative and executable, one contract (the settings folder amended by 0044) |
| [0006](0006-task-state.md) | Task state: a work file, a state file and an event log |
| [0007](0007-parallel-work-in-worktrees.md) | Parallel work in worktrees with a swappable launcher |
| [0008](0008-typescript-on-node.md) | TypeScript on Node, without a build step |
| [0009](0009-agent-adapter.md) | A thin agent adapter from day one (which `lth` runs amended by 0030) |
| [0010](0010-scope-of-v0.1.md) | Scope of v0.1 and the direction towards a factory (first milestone superseded by 0016) |
| [0011](0011-repository-conventions.md) | Repository conventions: git and language (changelog amended by 0022; the language of published text by 0033) |
| [0012](0012-judge.md) | A judge decides whether each criterion is met (amended by 0021 and 0025) |
| [0013](0013-judge-and-review-in-v0.1.md) | The judge and a minimal review enter v0.1 (amends 0010; rounds amended by 0025, flows in the browser added by 0038, the ui lens by 0039) |
| [0014](0014-yaml-dependency.md) | `yaml` is the one runtime dependency |
| [0015](0015-lint-and-format.md) | Lint and format with enforced spacing |
| [0016](0016-v0.1-for-daily-work.md) | v0.1 is the harness for daily work (supersedes part of 0010, amends 0001) |
| [0017](0017-orchestrating-session-and-task-sessions.md) | The orchestrating session and the task sessions (amends 0007; where the user answers amended by 0018) |
| [0018](0018-the-user-talks-only-to-the-orchestrating-session.md) | The user talks only to the orchestrating session (amends 0017; default launcher amended by 0019, a window session's wait by 0035) |
| [0019](0019-subagents-build-tasks-in-parallel.md) | Subagents build tasks in parallel (amends 0018; tasks in parallel superseded by 0020; `--stop` amended by 0028) |
| [0020](0020-run-work-in-three-ways.md) | Three ways to run work: one task, a split feature, tasks in parallel (supersedes part of 0019) |
| [0021](0021-the-judge-takes-a-recorded-test-run.md) | The judge takes a test run lathe recorded on the same commit (amends 0012) |
| [0022](0022-changelog-fragments.md) | Changelog entries are fragments, gathered at a release (amends 0011) |
| [0023](0023-an-approval-policy.md) | An approval policy: the user approves what is new, lathe reports what derives from it (amends 0003; the retro joins it in 0024) |
| [0024](0024-the-retro-joins-the-approval-policy.md) | The retro joins the approval policy with the closing summary (amends 0023) |
| [0025](0025-the-review-converges.md) | The review and the judge converge, after rsc's review (amends 0012 and 0013; amended by 0027 and 0039) |
| [0026](0026-one-verdict-per-change.md) | One verdict per change: the judge's holds while the task's change is the same (amends 0012 and 0021) |
| [0027](0027-the-merge-never-takes-a-blocker-away.md) | The lenses' merge never takes a blocker away: look-alike blockers are linked (amends 0025) |
| [0028](0028-work-done-ends-the-tasks-own-window-session.md) | `lth work done` ends the task's own window session (amends 0019) |
| [0029](0029-a-git-guard-in-the-hook.md) | A git guard in the hook, matched as plain text (amends 0003; a task handed over added by 0047) |
| [0030](0030-the-lth-on-the-path-runs-the-stable-copy.md) | The `lth` on the PATH runs the stable copy (amends 0009) |
| [0031](0031-installing-and-updating-lathe.md) | Installing and updating lathe: a clone, its releases and a previewed update |
| [0032](0032-lathe-sets-the-compaction.md) | lathe sets the agent's compaction window, and may hold a compaction mid-task (amends 0009) |
| [0033](0033-published-text-in-the-repos-language.md) | Published text is written in the repo's language (amends 0011) |
| [0034](0034-screenshots-of-the-interface.md) | A change to the interface comes with screenshots, taken on this machine and checked by the user |
| [0035](0035-an-idle-window-session-is-prompted.md) | An idle window session is prompted to read its inbox (amends 0018) |
| [0036](0036-a-task-in-another-tools-worktree.md) | A task in a worktree and a session another tool made (amends 0017, 0018 and 0020) |
| [0037](0037-a-session-lathe-did-not-open-is-told-by-the-hooks.md) | A session lathe did not open is told of its messages by the hooks (amends 0035 and 0036) |
| [0038](0038-flows-walked-in-the-browser.md) | A change's flows are walked in the browser, as data (amends 0013) |
| [0039](0039-a-ui-lens.md) | A change to the interface is reviewed through a lens of its own (amends 0013 and 0025) |
| [0040](0040-a-bilingual-project-site.md) | The project site is in English and Spanish (amends 0011) |
| [0041](0041-plain-requests-are-routed-to-skills.md) | Plain requests are routed to lathe's skills by the hooks |
| [0042](0042-the-knowledge-vault-and-its-project-wiki.md) | The knowledge vault and its project wiki: off by default, written through previews, read where it saves a question (its place, in the repo or outside it, amended by 0043) |
| [0043](0043-a-projects-wiki-and-shared-settings.md) | Where a project's wiki and shared settings live: in the repo or outside it, as the project chooses (amends 0002 and 0042; what a public repo's wiki shows before its push, amended by 0046; how shared settings are found and accepted, by 0049) |
| [0044](0044-settings-in-config-lathe.md) | lathe's settings live in `~/.config/lathe`, copied once from `~/.config/lth` (amends 0002 and 0005) |
| [0045](0045-the-index-of-a-wiki-in-the-repo-is-rebuilt.md) | The index and log of a wiki in the repo are rebuilt by lathe from one file per write, never committed (builds on 0043) |
| [0046](0046-a-wiki-others-may-read-is-shown-before-its-push.md) | The wiki of a repo others may read is shown to the user before its push (amends 0043) |
| [0047](0047-others-agreements-and-handovers.md) | A text by someone else counts once the user accepts it: handovers and agreements (amends 0003 and 0029) |
| [0048](0048-a-permission-prompt-in-a-window-is-a-wait.md) | A permission prompt in a task's window is a wait, told by the hooks (amends 0018 and 0035) |
| [0049](0049-shared-settings-are-read-from-the-base.md) | How shared settings are found, written and accepted (amends 0043) |
| [0050](0050-an-existing-project-is-brought-up-to-date-in-steps.md) | A project set up earlier is brought up to date in steps, each on the user's yes (builds on 0043 and 0049) |
| [0051](0051-the-user-allows-chosen-credential-files.md) | The user lets the agent read chosen credential files, with a yes typed in a terminal (amends 0003) |
