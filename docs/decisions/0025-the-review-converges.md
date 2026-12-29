# 0025. The review and the judge converge, after rsc's review

- Status: accepted · 2026-12-22 · amends ADR 0012 and ADR 0013 · amended by ADR 0027 · amended by ADR 0039

## Context
In #137 and #152, run in parallel, the first build met every criterion in minutes, and the review and the
judge then took hours: 36 review runs and five unblocks in #137. Every technical finding had to be fixed,
whatever its severity; each fix made both lenses stale, and a fresh reviewer read the whole diff again and
found a rarer corner of the same class; three rounds per lens ended in a block, and the user's unblock
started the count again. rsc's review (ericrisco/rsc-harness, `skills/review/SKILL.md`) and ai-rig's
review avoid each of these.

## Decision
- **Rounds end the review.** A task has at most three review rounds, every lens's together: the lenses of
  one commit share a round, and nothing starts the count again. A lens is not run again on a commit it
  already reviewed unless a decline, an answer from the user or its base is new.
- **Only a blocker blocks.** A finding is a `blocker` (a bug, a vulnerability, data lost or a criterion
  broken, with a concrete failure scenario), a `should-fix` (a real defect of narrow reach), a `nit`, or a
  `question` (a suspected defect the reviewer cannot show). Only a blocker stops the task; the rest go to
  the pull request's preview as notes, and are fixed only if the user asks.
- **Parked, not unblocked.** A blocker still open after the third round parks the task: it is blocked
  for the user, who chooses the way on: deliver with the blocker as a note, allow one focused fix whose
  round reads only the fix's diff, or drop the task. The unblock that started the review's count again
  goes away; the judge's keeps it until the judge moves to the delivery gate.
- **The rest of rsc's review** comes with the children of #172: the reviewer is given what the user
  decided and the severity rules; findings of all lenses are merged and each blocker is verified apart,
  and one older than the change is a note; the judge gives one verdict on the commit delivered; each
  finding closes with an outcome, measured.
- **The hash stays between lathe and the agent.** The user cannot verify it: the agent shows a preview's
  exact text and asks for their OK; a refused hash published nothing, and the user is told so with the
  new preview. As in rsc, it guards against drift between the preview and the publication, not tampering.

## Consequences
- ADR 0012's "three rounds with the judge, then the task goes to the user" and ADR 0013's "at most three
  rounds" per lens become three rounds per task, all lenses together, ending in a parked task.
- `lth work move <issue> <state> --way deliver|fix` previews the user's way on for a parked task; their OK
  approves it. A fix is allowed once.
- A review finding's severity names change from P1 to P3; earlier reviews read as blocker, should-fix and
  nit.
