# 0027. The lenses' merge never takes a blocker away: look-alike blockers are linked

- Status: accepted · 2026-12-22 · amends ADR 0025

## Context
ADR 0025 settled that the findings of all lenses are merged, so one defect raised by two lenses is one finding.
Whether two findings are one defect was decided from their text: kind, file, class, distance in lines, scenario,
quoted code and title (#176, #190). No such rule tells one defect from two that look alike: #190 went through nine
review rounds, each finding the opposite edge of the last fix. A wrong merge of two blockers loses one, and a defect
goes through unseen; a wrong split only shows one defect twice.

## Decision
- **A blocker is never merged.** Two blockers of the two lenses that look like one defect, by the same rule as
  before, are linked: both stay open, each names the other, and `lth review <id> --all` shows them together. This
  holds whether the lenses run at once or one after the other, and whatever round each was raised in.
- **Each lens settles its own.** A fix that answers both lets each lens settle its finding in its next round; a
  decline settles only the finding it names. A linked pair still open after the third round parks the task, as one
  blocker does: rounds are counted, not findings.
- **Notes and decisions are still merged** into the other lens's finding of the same defect, as ADR 0025 says; one
  carried from an earlier round is settled as merged in its history and counts, in `lth metrics`, with the outcome of
  the finding it went into.
- The verifier does not judge whether two findings are one defect: once blockers are not merged, the question no
  longer decides what blocks.

## Consequences
- A defect raised by both lenses as a blocker is listed twice, linked; one fix closes both.
- The rest of ADR 0025 stands.
