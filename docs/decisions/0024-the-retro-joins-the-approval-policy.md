# 0024. The retro joins the approval policy with the closing summary

- Status: accepted · 2026-12-21 · amends ADR 0023

## Context
A task's note in the knowledge vault now carries its retro (#152): what went wrong, what changed from the plan, the
lessons. `lth work close --retro-file` shows it in the closing summary's preview and the user approves both with one
hash. With `approvals` set to `policy`, ADR 0023 lets the closing summary of a merged pull request go out without a
preview; the retro, which only follows that same close, would then stop the close alone, or go into the vault unseen
and unsaid.

## Decision
- **With `policy`, the retro goes with the closing summary, as part of the same exception**: written to the task's
  note without a preview when the summary is, under the same conditions (the forge says the pull request is merged,
  a clean preview, once per task). It still goes through the scanner; a finding stops the close, and a scanner that
  could not run in full sends the summary and the retro through the preview.
- **It is always named in the close's answer**: the retro's text and the note it was written to (`retroByPolicy`),
  so the orchestrating session tells the user what was written and where.
- **With `all`**, the retro stays in the closing summary's preview and is written only after the user's OK.

## Consequences
- A batch of tasks under `policy` does not stop at close for the retro either.
- The retro is written to the user's own vault, not published to others; it is reported after, as the summary is.
