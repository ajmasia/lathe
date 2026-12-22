# 0021. The judge takes a test run lathe recorded on the same commit

- Status: accepted · 2026-12-18 · amends ADR 0012 · amended by ADR 0026

## Context
ADR 0012 has the judge run the test commands again itself. lathe's whole suite takes about four
minutes, and in #128 the judge ran fourteen times: eight of those left criteria `unverifiable` only
because it had not run the whole suite, while saying the code did what they asked and the tests it
named passed. Those criteria went to the user in the pull request's preview, though the suite had
passed on that same commit.

## Decision
- **`lth test <id>`** runs the repo's `commands.test` in the task's checkout and records the run in the
  task's folder (ADR 0006), outside the repo: its `HEAD`, its command, its exit code and the end of
  what it printed. lathe runs it, not the agent, so what is recorded is what the command did. It runs
  in a process group of its own within `test.timeout`; a run that does not finish, moves `HEAD` or
  changes tracked files is not recorded.
- **The judge may rely on that run**: given a green one recorded on the `HEAD` it judges, of the
  repo's test command as it is now, it counts the whole suite as passing, says so in its sealed
  verdict, and runs itself only the tests a criterion needs. A run on another `HEAD`, of another
  command, or red, is not used.
- With none for that `HEAD`, the judge runs the suite itself, as ADR 0012 says, within its timeout.
- A quote of a command counts when the command the judge ran, or any command of a `;` or `&&` chain it
  ran, starts with it, word for word (`npm test 2>&1 | tail -15` and `git status; npm test` hold a quote
  of `npm test`); the judge is asked to quote a command as it ran it. The recorded run's summary can be
  quoted as that command's output. A quote of a command neither ran is still dropped.
- The rest of ADR 0012 stands: the judge still reads the code and checks the evidence, and its
  verdict is still sealed with the `HEAD` it judged.

## Consequences
- The build skill runs the whole suite through `lth test` before the judge, on the commit that goes
  to the pull request; a new commit needs a new run, as it needs a new verdict.
- The judge's rounds take the time of the tests a criterion needs, not of the whole suite.
- Trust moves from the judge's own run to lathe's: the run is as trustworthy as the checkout it ran
  in, which `lth test` takes with no uncommitted changes to tracked files, as the judge does.
