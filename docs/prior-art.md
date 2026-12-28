# Prior art

lathe starts from scratch, but not from nothing. These are the projects it learns from, what it takes
from each and what it leaves out on purpose. Reviewed in December 2026; each project may have moved on.

## ai-rig (predecessor)

The author's previous harness (v0.1 to v0.19, now a private archive). lathe is its rebuild: same
author, a smaller scope and stricter rules on what stays out of a repo and what leaves the machine.

Taken:

- A short always-on rulebook; the conversation lives in skills and the CLI stays deterministic, with
  exit codes that tell the agent what to do (0 done, 3 act on this, 1 error).
- One work file per task with intent, criteria and observed evidence (or an explicit `not run`), and
  a `resume` that picks the task up after a compaction or a new session.
- One alignment round before any code; the change's risk deciding how it is reviewed; a reviewer with
  a clean context whose quotes are checked against the code, for a bounded number of rounds.
- Stacked branches, history rules and pushes with a lease.
- A knowledge vault per project: one note per task, a retro, and a wiki distilled from them.
- Its tests for the bugs that were hard to find (Unicode normalisation of file names, git edge cases,
  forge pagination, late required checks, idempotent closing), rewritten as lathe's specification.

Left out:

- Security built on parsing shell text and a mechanism per possible leak, which never converged
  under review; lathe defends against accidents with four small pieces (ADR 0003).
- Files in the repo it works on (`.rig/`, edits to `.gitignore`, `.worktreeinclude`, local settings).
- Most of its install, update and project-mode machinery, and features that saw little use; a bounded installer
  and a previewed update came back later (ADR 0031).

## rsc

[ericrisco/rsc-harness](https://github.com/ericrisco/rsc-harness): a meta-harness for many agents,
installed inside each project.

Taken:

- Checking what a commit or push really carries, not the command text.
- A recovery hint in every denial.
- A clean uninstall, a snapshot before any write, and a `doctor` that tells health from readiness.
- A receipt tied to the reviewed bytes, so what is published is what was reviewed.
- One folder per external tool with how to get its credential and a connection test that also proves
  a read-only connection cannot write (kept outside the repo in lathe).

- Its threat model: accidents, not a model trying to escape, with the platform doing the rest.
- Its review (ADR 0025): rounds per task, never reset, that end in a parked task instead of a loop; only a
  blocker blocks, the rest are notes; findings of every lens merged, each blocker verified apart, and one
  older than the change a note; the reviewer given the task's contract and what the user approved, severity
  rules and a list of false positives; the bug class, not the line; repeats marked; each finding closed with
  an outcome, measured. Its fix budget is left out.
- Its seal kept internal: the hash guards against drift between the preview and the publication, and the
  user approves the text, never a hash they cannot check.

Left out: files committed into every repo, a bootstrap script run from the repo, unreviewed automatic
commits to a shared branch, silent updates, guards that fail open in silence, and unwrapping shell
commands before a guard looks at them (lathe parses no shell).

## moises

[moisesrj97/skills](https://github.com/moisesrj97/skills): a set of global skills around an
orchestrator that takes a ticket to a pull request with green CI.

Taken:

- Subagents never run approval-gated or credentialed calls; they hand the exact command back to the
  main agent.
- A subagent's report counts only when it is sealed and its head matches the real commit.
- Typed exit codes for CI and pushes (behind the base, a required check late or missing).
- One preflight command with the facts about a change: packages touched and their dependents, files
  that collide with other branches, required checks, code owners.
- Parallel tickets with a limit, dependent ones stacked; structured retros; local run metrics.

Left out: safety that lives only in instructions, and a dependency on a specific branching tool.

For the orchestrator (ADR 0017), taken: one main session that does everything that publishes while the work
runs elsewhere; a worker's report sealed with its HEAD and refused when stale; waiting on typed events instead
of reading a worker's output; CI failures classified before fixing (a stale base, red on the base, flaky, this
change). Left out: subagents as the workers (a task gets a whole session in its own worktree and window, which
the user can talk to, and which stays open until the task closes); dispatching tickets without the user (they
still start each task, at most three open); and the token and cost side of its run metrics.

## noel

[noel-lopez/skills](https://github.com/noel-lopez/skills): a documented workflow of skills where the
human designs and the agent fills in each module.

Taken:

- A strict finding format for reviews (a verbatim quote, how to confirm it), reverting edits no
  finding asked for, and repeating a finding only with a new scenario.
- Four filters before commenting on someone else's pull request (reachable, owned by the change, not
  already declared, actionable); zero comments is a complete review.
- Later: merging a stack in order through an integration branch, and one writer of git history when
  tasks run in parallel.

Left out: project files and docs written into the repo by setup, and approval by prompt alone.

## Others worth watching

- Skill packs and personal harnesses: [superpowers and Everything Claude Code](https://github.com/koudicz/claude-harness),
  [JakeSelby/agent-harness](https://github.com/JakeSelby/agent-harness).
- Spec-driven frameworks: GitHub Spec Kit, OpenSpec, BMAD.
- Security hooks: [kiteguard](https://dhivakaranravi.github.io/kiteguard/print.html) (fails closed),
  [railgun](https://github.com/douglance/railgun), [claude-code-security](https://github.com/mbay7/claude-code-security).
  To study before writing lathe's own hooks.
- Maps of the ecosystem: [agent harness landscape](https://github.com/FlorianBruniaux/claude-code-ultimate-guide/blob/main/guide/ecosystem/agent-harness-landscape.md),
  [awesome-cli-coding-agents](https://github.com/bradagi/awesome-cli-coding-agents).
