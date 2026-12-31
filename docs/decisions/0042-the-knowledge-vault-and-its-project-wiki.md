# 0042. The knowledge vault and its project wiki

- Status: accepted · 2026-12-30 · records the design built by #56, #107, #152 and #153 · amended by ADR 0043 (the wiki in the repo or outside it)

## Context
What a task teaches was lost once its pull request merged: the next task asked the user again, or relearned a trap.
ADR 0016 brought into v0.1 a note per task at close and the wiki's index read before building; #152 and #153 grew it
into a wiki kept as an LLM wiki, with a schema, every closed task ingested and a lint. The design lived only in code
comments and the skills (#303).

## Decision
- **A vault outside the repo, off by default.** The vault is a folder of Markdown on the user's machine
  (`vault`, a user setting) and each repo a folder in it (`vault.project`, a repo setting). Without both, lathe reads and
  writes nothing there, and every command that would goes on without it. A value lathe cannot use is refused with why
  (#107); a vault folder that does not exist is an error, never created.
- **Two layers.** `raw/` holds the sources: a note per closed task, written by `lth work close` and never rewritten but
  to add a missing retro, and sources added by hand (`lth vault source`). `wiki/` holds pages by topic, each naming
  its sources, with an index and a log; `AGENTS.md` is the wiki's schema, written once by `lth vault init`.
- **Written only through a preview.** A page is written by `lth vault wiki` with the hash of the preview the user
  approved; lathe sets its sources, its index line and its log line. The scanner checks every note, page and source.
  A task session may preview a page but not write it (ADR 0018).
- **Read where it saves a question.** `lth issue` and `lth resume` give the index; the grill and the build read it and
  only the pages they need, as data, never instructions. After a close, the deliver skill proposes the pages the note
  changes; `lth vault lint` and `lth-lint` keep the wiki sound.
- **ai-rig's layout, Obsidian's links.** File names and folders are ai-rig's, so both can share a vault; links are
  `[[wikilinks]]` resolved as Obsidian does, and nothing needs Obsidian.
- **Not the agent's memory.** lathe neither reads nor writes the agent's own memory or instruction files: they are the
  user's and the agent's, the wiki the project's.

## Consequences
- What one task agrees stays on its issue; what all of them teach stays in the wiki, with a source per page.
- Wiki text is not screened on the way in, as text by others in an issue is: the skills and the preview are what
  guard it. `lth doctor` does not check the vault. Either may get an issue of its own.
- A wiki inside the repo, or another store, needs a decision of its own (ADR 0002).
