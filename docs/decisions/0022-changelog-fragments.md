# 0022. Changelog entries are fragments, gathered at a release

- Status: accepted · 2026-12-18 · amends ADR 0011 · several sections in one fragment added by #301

## Context
ADR 0011 has every change add its entry to `CHANGELOG.md` under `Unreleased`, in the same change.
Every entry goes to the same place, so two pull requests built in parallel always conflict there:
the second needs a rebase, and its review lenses and judge run again on the new commit (#133 after
#130).

## Decision
- **A change writes its entry as a fragment**: `changes/<issue>.md`. Its first line is its section
  (`Added`, `Changed`, `Fixed`, `Removed` or `Security`); the rest are its entries, as they read in the
  changelog. A later line that is only a section's name starts the next section, so one change that adds one thing
  and fixes another writes both in one fragment (#301). Two changes never touch the same file.
- **A release gathers them**: `npm run changelog -- <version>` writes the fragments into
  `CHANGELOG.md` under that version, by section and in issue order, after the entries `Unreleased`
  held, leaves `Unreleased` empty and removes the fragments. A fragment with an unknown section, a section named twice or
  one with no entry stops it, and with no fragments it says so; either way it changes nothing.
- **Only a release edits `CHANGELOG.md`**: CI fails a pull request that changes it unless its
  branch is `release/*`.
- The gathering is a script of this repo, not an `lth` command: the changelog is lathe's own
  convention, not one it puts on the repos it works on (ADR 0002). lathe's skills, written for any
  repo, do not change; AGENTS.md asks for the fragment.
- The rest of ADR 0011 stands.

## Consequences
- Parallel pull requests no longer conflict over the changelog.
- What `Unreleased` held before this decision stays there until the first release gathers it.
- A change's entry is read in `changes/` until its release, not in `CHANGELOG.md`.
