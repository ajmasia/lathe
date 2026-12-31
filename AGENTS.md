# lathe

A personal harness for coding agents, run as `lth`. For what works today, see the status in [README.md](README.md).

## Before changing anything

- Read [docs/decisions](docs/decisions/README.md): a change that contradicts an accepted decision
  needs a new decision record first.

## Conventions

- Everything in the repo is English; only the conversation with the user follows their language
  (ADR 0011), and the project page, `docs/index.html`, carries a Spanish translation of its English (ADR 0040). Issues
  and pull requests are written as if the repo were public.
- TypeScript run by Node 24 or later, no build step; a new runtime dependency needs an ADR (ADR 0008).
- Git (ADR 0011): one branch per issue `<type>/<issue>-<slug>`, Conventional Commits with the
  component as scope and no attribution trailers, a GitHub pull request with `Closes #N`; CI runs on
  the pull request and the user merges. Never push to `main`. Write the change's changelog entry as
  `changes/<issue>.md` in the same change, its first line the section (`Added`, `Changed`, `Fixed`,
  `Removed` or `Security`), the rest its entries, and a later line of a section's name alone starts the next section;
  never edit `CHANGELOG.md`, which only a release
  changes, with `npm run changelog -- <version>` (ADR 0022).
- `lth` writes nothing in the repos it works on (ADR 0002), except what a project chose in setup to keep in its repo,
  which goes in through a pull request (ADR 0043).
- Only `src/agent/<agent>.ts` names an agent's tools, files or formats (ADR 0009); a test checks it.
- Files are grouped by a name prefix, not by folder (`npm test` reads `test/*.test.ts`): a module's parts are
  `<module>-<topic>.ts` (`deliver-push.ts`, `deliver-ci.ts`), its tests `<module>-<topic>.test.ts`, and what
  they share `test/harness-<module>.ts`. No file is over 800 lines; the lint fails on one that is.

## Tracker

GitHub issues at https://github.com/ajmasia/lathe/issues. Labels: `type/*`, `status/*`, `area/*`
(the components); milestones by version.

## Workflow

lathe builds itself. Each issue goes through `lth` and its skills, which `lth install` puts at user
level:

- `lth-setup` configures a repo once; `lth doctor` says whether it is ready.
- Everything in lathe that runs is tier 2, so it gets the security lens; only tests alone are tier 1, and
  docs tier 0. On each machine, from the main checkout (a task session may not set config), run
  `lth config set risk.tier2 "src/**, skills/**, bin/**, hooks/**, scripts/**, AGENTS.md, CLAUDE.md, .github/**, package.json, package-lock.json, *.config.*, tsconfig.json"`;
  `lth doctor` warns until a repo sets its `risk.tier2`.
- `lth work start <issue> --worktree` starts a task: its branch, its own worktree and its work file.
- `lth-grill` aligns the issue with the user before any code; `lth-split` writes a feature too large for one
  pull request as a spec and slices it into child issues, and runs them one by one, stacked, from
  `lth run <parent>`.
- `lth-build` builds it tests first, with evidence per criterion, then runs the review lenses its risk tier
  asks for and the judge.
- `lth-deliver` pushes through the scanner, opens the pull request through the user's preview,
  follows CI and closes the task after the user merges.
- `lth-orchestrate` runs the orchestrating session in the main checkout, the only session the user talks
  to (ADR 0017 to 0020): it aligns each task with the grill, builds one task alone itself, starts tasks in
  parallel in sessions of their own with `lth work open` (a tmux window inside tmux, a background session
  outside) and builds nothing while they run, checks each hand-back with lth, brings the user every
  question and preview, and delivers each built task.
- `lth-lint` checks the project wiki with `lth vault lint`, reads the pages it flags for contradictions and
  stale claims, and proposes each fix, written only after the user's OK.
- `lth resume <issue>` gives a task's state, criteria, evidence and next step; `lth status` lists
  every task.

A task's work file, state and event log live outside the repo (ADR 0006); nothing of them is
committed.

## Commands

- Install: `npm ci`.
- Test: `npm test` (runs `node --test` on `test/*.test.ts`; `test/fixtures/` holds stand-ins, not tests); one file: `node --test test/<file>.test.ts`.
- What deserves a test, and at which level (in-process first; the `lth` process for one cycle per tracker and
  what only a process can show): [docs/testing.md](docs/testing.md).
- Type check: `npm run typecheck`.
- Lint and format check: `npm run lint`; fix both: `npm run format` (ADR 0015). Code goes in logical blocks
  separated by blank lines; the lint enforces it.
- CLI: `node bin/lth.js <command>` (`lth help` lists them); `bin/lth.js` checks the Node version, then loads `src/cli.ts`.
  The `lth` that `node bin/lth.js install` puts in `~/.local/bin` runs the installed copy, not this checkout (ADR 0030).
