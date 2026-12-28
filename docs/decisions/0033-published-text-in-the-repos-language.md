# 0033. Published text is written in the repo's language

- Status: accepted · 2026-12-28 · amends ADR 0011

## Context
ADR 0011 has everything lathe's skills write in English, issues, pull requests and comments included. A team repo may
write those in another language (#225), and its code and commits still in English.

## Decision
- **`language` is a repo setting**, a language code (`es`, `pt-BR`): the language of what the skills publish, which is
  pull requests' descriptions, comments, issues and closing summaries. Unset, it is English. There is one for everything published,
  not one per kind of text, and none for this machine.
- **`lth resume` and `lth issue` give it** to the skills. A value that is not a code is refused when it is set; one
  written by hand in the file comes as `languageProblem`, and the skills write in English and tell the user.
- **A pull request's title stays in English**, whatever `language` says: a squash merge makes it a commit's subject,
  and commits stay in English.
- **The rest stays in English too**: code, commits, branches, changelog fragments and lathe's own files (the work file, the
  task's note with its retro, the wiki).
- **So does what lathe writes or looks for in a published text**: the Risk section, a pull request's required headings
  (Problem, Solution, Testing, How to revert), the `## Agreement`, `## Spec` and `## Criteria` headings, and lines such
  as `Closes #N` and `Blocked by #N`. A repo that wants other pull request headings uses its template, which lathe
  follows (#226).
- The conversation still follows the user's language, whatever the repo's.

## Consequences
- lathe's own repo sets no `language`: everything in it stays in English, as ADR 0011 says.
- lathe does not check which language a text is in: the user sees the exact text in its preview.
- A pull request in such a repo has an English title over a description in the repo's language.
