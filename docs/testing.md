# Testing

What deserves a test in lathe, and at which level. The suite is `npm test`; see AGENTS.md for the commands.

## What deserves a test

- **A behaviour**: what a command does to a task, a repo, a tracker or a forge, and what it answers (its exit
  code, its data, the state and events it writes). Every behaviour has a test.
- **A security rule**: anything that keeps a secret in, keeps other people's text from steering the agent, or keeps
  a check from being skipped (ADR 0003). Every one has a test, and it is never removed: at most it moves to a
  cheaper level.
- **A review finding** only when it could come back: a defect a later change could bring back again gets a test
  that fails without the fix. A finding about something that cannot recur needs none.

What does not deserve a test of its own:

- **A message's wording.** Assert the outcome (the result's `ok` and `code`, the data, the state, the event log,
  what the tracker or the forge received), not the text. Keep a wording assertion only where the text is the
  contract: what the user must see to act, or a hint that names the command to run next.
- **A case another test already covers.** Two tests of the same rule are one too many; extend the one that exists.

## At which level

- **A function, in-process.** Most tests. Commands are plain functions with their dependencies passed in
  (`judgeTask`, `reviewTask`, `createPr`, `pushTask`, `startTask`...); they return a `Result`. Call them on a state
  prepared for the test: `test/harness.ts` gives a scratch repo with a bare remote, an in-memory tracker and forge,
  the stand-in agent, and a home of its own set on `process.env` for the test only. Real `git` in a temporary repo
  is fine; a fake `gh` process per call is not needed here.
- **The `lth` process.** Only for what only a process can show: the CLI's parsing and exit codes, the hook, the
  launcher, an external adapter speaking over stdin and stdout, and **one whole cycle per tracker and per command's
  test file** (start, criteria, build, push, judge, review, pull request) to prove the pieces are wired together.
  `test/cycle.ts` and `test/helpers.ts` (`lth()`) run them.

No test runs on the user's own home: `test/helpers.ts` gives each test process an empty one, since a function that
reads a setting there would copy the user's old settings folder ([ADR 0044](decisions/0044-settings-in-config-lathe.md)).

Each `lth` a test starts costs hundreds of milliseconds (a node process, and the fake `gh` it starts in turn); the
function costs a few milliseconds plus its git.
When a test checks a rule through the process, move it in-process and keep the process for the cycle.
