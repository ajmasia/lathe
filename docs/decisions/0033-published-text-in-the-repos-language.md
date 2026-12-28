# 0033. Published text is written in the repo's language

- Status: accepted · 2026-12-28 · amends ADR 0011

## Context
ADR 0011 has everything lathe's skills write in English, issues, pull requests and comments included. A team repo may
write those in another language (#225), and its code and commits still in English.

## Decision
- **`language` is a repo setting**, a language code (`es`, `pt-BR`): the language of what the skills publish, which is
  pull requests' descriptions, issues' bodies, comments and closing summaries. Unset, it is English. There is one for
  all of them, not one per kind of text, and none for this machine.
- **`lth resume` and `lth issue` give it** to the skills. A value that is not a code is refused when it is set; one
  written by hand in the file comes as `languageProblem`, and the skills write in English and tell the user.
- **Titles, an issue's and a pull request's, stay in English**, whatever `language` says: `lth work start` names the
  branch from the issue's title, a squash merge makes the pull request's a commit's subject, and both stay in English.
- **The rest stays in English too**: code, commits, branches, changelog fragments and lathe's own files (the work
  file, the task's note with its retro, the wiki).
- **So does what lathe writes or looks for in a published text**: the Risk section, a pull request's required headings
  (Problem, Solution, Testing, How to revert), the `## Agreement`, `## Spec` and `## Criteria` headings, and lines such
  as `Closes #N` and `Blocked by #N`. A repo that wants other pull request headings uses its template, which lathe
  follows (#226).
- The conversation still follows the user's language, whatever the repo's.

## Consequences
- lathe's own repo sets no `language`: everything in it stays in English, as ADR 0011 says.
- lathe does not check which language a text is in: the user sees the exact text in its preview.
- An issue or a pull request in such a repo has an English title over a text in the repo's language.
- An issue the user or a teammate titled in another language still gives its branch a slug in it: lathe takes the title
  as it is.
