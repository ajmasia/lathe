# 0012. A judge decides whether each criterion is met

- Status: accepted · 2026-12-14 · amended by ADR 0021 · amended by ADR 0025 · amended by ADR 0026

## Context
Review looks for defects in the code. Nothing yet decides whether what was built does what the issue
asked, except the user reading every pull request. That does not scale to tickets in parallel
(ADR 0010): the user has to be able to trust a pull request they did not watch being built.

## Decision
- **A judge**, separate from review, decides for each acceptance criterion whether it is met. It
  gives no opinion on style and proposes no improvement.
- It is a subagent with a clean context. Its inputs are the specification (the issue's criteria and
  the agreement), the diff and the evidence in the work file; **never the author's reasoning**.
- It does not trust the evidence: it runs the test commands again in the task's worktree. Its tools
  read files and run tests; it cannot write, commit or reach the network.
- **Verdict per criterion**: `met`, `not met` or `unverifiable`, each with a quote (`path:line` or the
  output of a command it ran). The CLI drops any quote that does not exist in the code or in that
  output; a criterion left without a quote is `unverifiable`.
- The verdict is **sealed with the `HEAD` it judged** and written by the CLI in the task's folder
  (ADR 0006). A new commit makes it stale. `lth` refuses to open a pull request with a stale verdict
  or with any criterion `not met`.
- `unverifiable` is never guessed: it goes to the user's decision queue.
- **A light pass when the task starts**: every criterion must be checkable. A vague one is clarified
  then, with the user, not at the end. The task cannot move to `aligned` until it passes.
- When the agent adapter allows it (ADR 0009), the judge runs on a different model from the one that
  built the change.
- **Cycle**: build → judge → review (code and security) → the user's preview → pull request. At most
  three rounds with the judge; if it does not converge, the task stops and goes to the user.

## Consequences
- The task's state machine (ADR 0006) gains a gate: `built` moves on to delivery only with a fresh
  verdict where every criterion is `met` or queued as `unverifiable` with the user's answer.
- Criteria have to be written so they can be checked; the light pass enforces it from the first day
  of each task.
- The agent adapter's capabilities include starting a subagent with restricted tools and, where
  possible, a chosen model.
