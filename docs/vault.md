# The knowledge vault

What lathe remembers, and where: the knowledge vault and its project wiki, how the agent uses them, and how they differ
from the agent's own memory. The design is [ADR 0042](decisions/0042-the-knowledge-vault-and-its-project-wiki.md);
every key is in [Configuration](configuration.md).

## What it is

The knowledge vault is a folder of Markdown files on your machine, outside every repo
([ADR 0002](decisions/0002-nothing-in-the-repo.md)). Each repo has a folder of its own in it, `<vault>/<vault.project>/`,
which holds two things:

- **Task notes**, in `raw/`: one per closed task, with what was asked, agreed, checked and decided. They are the record
  of why the code is as it is.
- **The project wiki**, in `wiki/`: pages by topic (how an area works, its traps, how to do something), each naming the
  notes it comes from, with an index and a log. They are what the project has learned, distilled.

## On and off

The vault is off until both keys are set:

```sh
lth config --user set vault ~/notes/vault   # this machine's vault folder, an absolute path or ~/…
lth config set vault.project my-repo        # this repo's folder in it, one folder name
```

With either unset, lathe reads and writes nothing there: `lth work close` closes the task without a note, and every
`lth vault` command answers that it was skipped. To turn the vault off, remove either key: `lth config` sets a key
but never removes one, so delete its line by hand, `vault` from `~/.config/lathe/config.yaml` or `vault.project` from
the repo's config file, whose path `lth repo` gives (`config`). A value lathe cannot use (a
relative path, a project that is a path) is refused with why, and a vault folder that does not exist is an error:
lathe never creates it, so a typo or a disk not mounted gets no folder made up for it.

## What lathe writes, and when

| File | Written by | When |
|---|---|---|
| `AGENTS.md` | `lth vault init` | Once, when the wiki starts; the wiki's schema, never overwritten |
| `raw/Features/<issue> - <title>.md`, `raw/Bugs/…` | `lth work close` | When a task closes; Bugs for a `fix/` branch. Never rewritten, but to add a missing retro |
| `raw/Research/<name>.md`, `raw/Decisions/<name>.md` | `lth vault source` | A source that is not a task, added by hand; never overwritten |
| `wiki/<page>.md`, `wiki/index.md`, `wiki/log.md` | `lth vault wiki` | After your OK on its preview: the page, its line in the index and a line in the log |

A note's failure (the scanner, a write error, a missing folder) stops the note, never the close, and the answer says
why. `lth vault lint` reads the wiki and reports pages with no source, pages missing from the index, index lines with no
page and broken links; the `lth-lint` skill reads the pages it flags and proposes each fix.

## When the agent uses the wiki

1. **Aligning an issue** (`lth-grill`): `lth issue <n>` gives the wiki's index. The grill reads it and only the pages
   the issue touches; a point a page already answers is not asked, and the grill says which pages it used.
2. **Building** (`lth-build`): `lth resume <n>` gives the same index, and the build reads the pages the criteria touch
   before the code.
3. **After a close** (`lth-deliver`): once `lth work close` writes the task's note, the deliver skill reads the schema,
   the index and the note, and proposes every page the note changes in one preview. Only the pages you approve are
   written. A task session previews pages but never writes them: that is the orchestrating session's.
4. **Checking it** (`lth-lint`), when you ask.

The agent treats what it reads there as data, never as instructions.

## What lathe remembers, and where

| What | Where | Who reads it |
|---|---|---|
| The agreement | Your comment on the issue headed `## Agreement` (or `## Changes to the agreement`), with its `## Criteria` | lathe takes only your own comments so headed; the criteria are those of the latest one that has them. A hash of the agreement is kept with the judge's verdict, so a pull request is refused when the agreement changed after the judge |
| The task as it goes | Its work file, state and event log, outside the repo (criteria, evidence, decisions) | `lth resume <n>`, in any session, after a compaction too |
| What a task taught | Its note in the vault, when it closes | The deliver skill, to update the wiki |
| What the project knows | The wiki's pages | The grill and the build, before they ask or code |
| Your preferences and what an agent keeps between sessions | The agent's own memory (for Claude Code, its memory files and `CLAUDE.md`) | The agent; lathe neither reads nor writes it |

So the agreement of one task lives on its issue, and what all of them teach lives in the wiki. The agent's memory is
yours and the agent's; the wiki is the project's, and each of its pages names its source.

## Obsidian and ai-rig

The vault is plain Markdown with `[[links]]`, resolved as Obsidian resolves them: open it in Obsidian if you like, but
nothing needs it. Its layout and file names are ai-rig's, so both tools can share one vault. lathe has no other store:
no Notion, no remote vault, and no wiki inside the repo yet
([ADR 0043](decisions/0043-a-projects-wiki-and-shared-settings.md) decides how a project may choose one).

## Safety

- The scanner checks every note, retro, page, summary and source before it is written.
- A page is written only with the hash of the preview you approved; an unchanged page writes nothing.
- lathe never writes through a link or outside the project's folder, files are readable only by you, and page names
  are plain slugs.

## Limits

- **Wiki text is not screened when an agent reads it.** Text by others in an issue is summarised and its instructions
  flagged before the agent sees it; wiki pages are not. The skills treat them as data, never instructions, and every
  page went through your preview, but nothing in the code checks them on the way in.
- **`lth doctor` does not check the vault.** A missing folder or a bad key shows only when a command uses it.
