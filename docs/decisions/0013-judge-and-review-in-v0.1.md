# 0013. The judge and a minimal review enter v0.1

- Status: accepted · 2026-12-14 · amends ADR 0010 · amended by ADR 0025 · amended by ADR 0038 · amended by ADR 0039

## Context
ADR 0010 left the clean-context reviewer out of v0.1, and ADR 0012 adds a judge whose cycle is build,
judge, review, preview, pull request. v0.1 is done when lathe builds itself: a handover without the
judge and the review would be a lathe that does not run its own cycle yet, and the first issues it
built for itself would skip the gate that sets it apart.

## Decision
- **The judge enters v0.1** as ADR 0012 describes it.
- **A minimal review enters v0.1**: one clean-context reviewer with two lenses, code and security, at
  most three rounds, keeping only findings whose quotes exist in the code.
- The judge and the review share their mechanics with the security subagent (ADR 0003): a
  clean-context subagent with restricted tools, quotes checked by the CLI, results sealed with the
  `HEAD` they looked at.
- Running the judge on another model stays a capability of the agent adapter (ADR 0009); v0.1 may
  declare it without using it.
- The end-to-end check of v0.1 includes the judge's verdict and the review before the preview.

## Consequences
- v0.1 gains two slices, between delivery and the skills; the build and deliver skills run the whole
  cycle.
- More lenses, the reviewer on another model and reviews of other people's pull requests stay after
  the handover.
