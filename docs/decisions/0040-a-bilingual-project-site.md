# 0040. The project site is in English and Spanish

- Status: accepted · 2026-12-29 · amends ADR 0011

## Context
Everything in the repo is English (ADR 0011). lathe's project page (#286) is the first place a newcomer reads, and its
first readers include Spanish speakers, who should not need English to learn how to start.

## Decision
- **The project page, `docs/index.html`, carries a Spanish translation of its English text.** English is the source:
  a change is written in English first, then in Spanish, in the same change.
- **One page, two languages**: each block is written in both, and a switch shows one at a time, starting from the
  browser's language and keeping the reader's choice in that browser.
- **Nothing else changes**: code, commits, branches, issues, pull requests, comments and the reference pages in `docs/`
  stay English (ADR 0011, and ADR 0033 for text lathe publishes in other repos).

## Consequences
- A test checks that both languages name every skill and every command, and that each block has its pair.
- Keeping two texts in step is the cost; a static site generator with translations is the way out if the site grows.
