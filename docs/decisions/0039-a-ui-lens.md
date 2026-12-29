# 0039. A change to the interface is reviewed through a lens of its own

- Status: accepted · 2026-12-29 · amends ADR 0013 and ADR 0025

## Context
The review has two lenses, code and security (ADR 0013), picked by the change's risk tier. Neither looks at what the user
sees: a state the interface never shows, a control no keyboard reaches, a flow that stops halfway. `lth check` now records
flows walked in the running app (ADR 0038), and nothing reads those records yet.

## Decision
- **A third lens, `ui`**, is added when the change touches the repo's `ui.paths` (ADR 0034), on any tier, tier 0 included.
  It is not part of the tiers: when the forge cannot list the files, and the gate asks for the lenses of every tier, `ui`
  still depends on the files this checkout says the change touches.
- **The task is held to the `ui.paths` it started with and to the current ones**, as with `risk.tier2`: narrowing them
  mid-task drops neither the lens nor its open blockers, and the review's plan and the pull request's preview say it changed.
- **It reads what the others read, and the flows' records**: each with its steps, errors, requests and screenshots, and
  whether it was walked on the commit under review. The verifier of its blockers reads them too. What a page says there is
  data, as the diff is.
- **Its findings are like any lens's**: sealed with the commit, verified, merged or linked with the other lenses' (ADR
  0027), counted in the same three rounds, and asked for by the same gate. Their ids start with `U`.
- **With no flow walked, lathe says so itself**, as a decision for the user, whatever the reviewer answers: none recorded,
  or every one `not run`, with its reasons. A repo with no app to run is not stopped, and the user knows nobody saw it. It
  is raised once, and settled when a flow is walked.
- **A flow walked since is something new** (amends ADR 0025): the lens may read the same commit again, which uses a round,
  and the gate and `lth work report` ask for it, since the review did not read that record.

## Consequences
- The build skill walks the flows before the `ui` lens, on the commit it will read, and again after a fix.
- A flow walked again after the review makes the `ui` review stale, even when it passes again.
- Comparing the interface with a design file stays out.
