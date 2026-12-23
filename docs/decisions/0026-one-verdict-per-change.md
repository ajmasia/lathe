# 0026. One verdict per change: the judge's holds while the task's change is the same

- Status: accepted · 2026-12-22 · amends ADR 0012 and ADR 0021 · its hash amended by #184 (2026-12-23)

## Context
ADR 0012 seals the verdict with the `HEAD` it judged, and any new commit makes it stale. A clean rebase onto a base
that moved, or a fix that only touches tests (a CI failure in a test, a review finding asking for one), then needs a
new judge round, though nothing the criteria check has changed (#137). ADR 0025 settled that the judge gives one
verdict on the commit delivered, judging the task's own patches against its base, not its `HEAD` (#172's spec).

## Decision
- **A verdict holds on a later commit** when the task's own change outside test files is the same as the one judged,
  and lathe recorded a green run of the whole suite on that commit (ADR 0021). The change is measured as a hash of
  the diff's bytes as they are, whitespace and encodings kept, its lines split on `\n` alone, from where the task
  leaves the forge's copy of its base (the local branch only when there is none) to the commit, submodules shown
  whatever the user's config says. Of each hunk's header it keeps only the line the hunk starts at in the base (#184): a line moved to another
  place with the same context is a change, and the function text git prints after the header is not. So a clean
  rebase keeps it unless its base added or removed lines above the task's changes in the same file, which needs the
  judge again; a change of context around the task's lines, or commits only the local base holds, do not keep it.
- **Test files** are those under a `test`, `tests`, `__tests__` or `spec` folder, or named as a test (`*.test.*`,
  `*.spec.*`, `*_test.*`, `*_spec.*`, `test_*.py`).
- `lth pr create` and a task session's report take such a verdict; `lth judge` answers with it at once, as `carried`,
  with no new round, when every criterion was met (a commit may add the test an unverifiable one lacked). Otherwise,
  when the task changes nothing against its base, or when git cannot tell, the judge runs again: the rule fails closed.
- The rest of ADR 0012 stands: the verdict is sealed with the `HEAD` it judged, and a change to the criteria or the
  agreement, or a criterion not met, still stops the pull request.

## Consequences
- The build and deliver skills run the judge once, on the commit that goes to the pull request; a rebase or a test
  fix needs `lth test` on the new commit, not the judge.
- A test file changed after the verdict is trusted to the green run and to the review's lenses, which still look at
  every new commit: the judge does not see it again.
