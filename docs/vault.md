# The knowledge vault

What lathe remembers, and where: the knowledge vault and its project wiki, how the agent uses them, and how they differ
from the agent's own memory. The design is [ADR 0042](decisions/0042-the-knowledge-vault-and-its-project-wiki.md);
every key is in [Configuration](configuration.md).

## What it is

A project's knowledge is a folder of Markdown files, with the same layout wherever it is kept:

- **Task notes**, in `raw/`: one per task, with what was asked, agreed, checked and decided. They are the record of why
  the code is as it is.
- **The project wiki**, in `wiki/`: pages by topic (how an area works, its traps, how to do something), each naming the
  notes it comes from, with an index and a log. They are what the project has learned, distilled.

## Where it lives

Each project chooses, and `lth-setup` asks ([ADR 0043](decisions/0043-a-projects-wiki-and-shared-settings.md)). With
nothing chosen there is no wiki, and lathe writes nothing in the repo. The settings a team shares, `lathe.yaml`, live beside
it ([Configuration](configuration.md#shared-with-the-team)).

| Place | Set with | What it means |
|---|---|---|
| In the repo | `lth config set vault.place repo` | The folder is `docs/wiki/`. A task's note and pages are commits of its branch, reviewed and merged with its code. A clone brings them |
| Outside it | `lth config set vault.place ~/notes/my-repo` | The folder is that one, on your machine: an absolute path or `~/…`, whose parent exists. Pages are written after the close, each through its preview |
| None | `lth config set vault.place none` | lathe reads and writes no wiki, even with a vault set |

**A public repo.** Its wiki is public too: the notes hold each task's decisions and evidence. When the repo is public, or
the forge does not say who reads it, `lth config set vault.place repo` stops and says so, and setup asks you again. Only
after your second yes does it run with `--public`. From then on, nothing of the wiki leaves your machine before you have
seen it: `lth work push` first shows each text of it that the branch's unpushed commits hold, with a second review, and
pushes only after your OK ([ADR 0046](decisions/0046-a-wiki-others-may-read-is-shown-before-its-push.md)). A text committed
and then taken out is shown too, as the history would publish it. In a private repo a push asks nothing.

**One vault for several repos.** Before `vault.place`, the folder was given in two keys, and they still work when
`vault.place` is not set:

```sh
lth config --user set vault ~/notes/vault   # this machine's vault folder, an absolute path or ~/…
lth config set vault.project my-repo        # this repo's folder in it, one folder name
```

The project's folder is then `<vault>/<vault.project>/`. With either unset too, `lth work close` closes the task without a
note, and every `lth vault` command answers that it was skipped. To turn a vault off for a repo, set `vault.place` to
`none`.

A value lathe cannot use (a relative path, a folder inside the repo, a project that is a path) is refused with why. A
folder outside the repo whose parent does not exist is an error: lathe never creates it, so a typo or a disk not mounted
gets no folder made up for it.

**Moving it.** From outside the repo, `lth setup upgrade --place repo` or `--place <folder>` moves it for you: it shows the
files first, scans what would go in the repo, keeps the links, and leaves the old folder as it is. Into the repo it goes on a branch, and
changes made in the old folder before the merge go on another one. It names the links that lead to other projects of the
vault, which would lead nowhere. A finding of the scanner, such as a path of your home folder in an old note, stops it until you take it out.

By hand, and always to take one out of the repo: the layout is the same, so moving a wiki is copying its whole folder,
hidden files included, and setting `vault.place`.

- **Out of the repo**: run `lth vault lint` first, so that the index and the log are up to date in the copy.
- **Into the repo**, also one it came from: copy it on a branch and run `lth vault init` there. It adds what git leaves
  out and keeps the index and the log it had.

Without the hidden `wiki/.entries/`, a wiki copied out of a repo and back, with no page written outside in between, loses
its index and its log. lathe cannot tell that index from an old one of its own, which may hold a text you took out.
For the same reason, a line you add by hand to the copy's index is lost on the way back unless lathe wrote a page outside
first. The page stays, and `lth vault lint` names it as missing from the index.

## What lathe writes, and when

| File | Outside the repo | In the repo |
|---|---|---|
| `AGENTS.md`, the wiki's schema, never overwritten | `lth vault init`, once | `lth vault init`, or the first write |
| `raw/Features/<issue> - <title>.md`, `raw/Bugs/…` for a `fix/` branch | `lth work close`, when the task closes. Never rewritten, but to add a missing retro | `lth vault note`, on the task's branch before its review. Written again when you run it again, until the base has it |
| `raw/Research/<name>.md`, `raw/Decisions/<name>.md`, never overwritten | `lth vault source`: a source that is not a task, added by hand | The same, on a branch |
| `wiki/<page>.md` | `lth vault wiki`, after your OK on its preview | `lth vault wiki`, on the task's branch; your OK is on the pull request |
| `wiki/index.md`, `wiki/log.md` | A line each, with the page | Rebuilt by lathe from `wiki/.entries/`, not in git |

**In the repo, everything goes through a pull request.** lathe refuses to write there on the base branch. The pull
request's preview lists every file of the wiki it carries, as new, changed or removed, and says when the task's note is
missing. Your OK on it covers them. One changed after the pull request opened is shown again. Closing the task then writes
nothing more: its retro goes in the note, with `lth vault note --retro-file <file>`, before the review.

**Two tasks at once never conflict on the index.** Each page written leaves its index and log lines in a file of its own
in `wiki/.entries/`, committed with the page. Git merges them by itself, and lathe rebuilds the index and the log when it
next reads the wiki ([ADR 0045](decisions/0045-the-index-of-a-wiki-in-the-repo-is-rebuilt.md)). Two branches that change
the same page still conflict, as any file does. Do not edit `index.md` by hand there: the next rebuild undoes it. To take a text out of the index and
the log, remove its page's file from `wiki/.entries/` (or its line from `0-index.md` and `0-log.md` there), then write the
page again with another line.

**Outside the repo, a page that changed is not overwritten.** When a page is not as it was at its preview, because another
session, another machine or you changed it, `lth vault wiki` writes nothing and says so. Its text is then read again and
previewed again. lathe does not sync the folder between machines: that is yours.

Outside the repo, a note's failure (the scanner, a write error, a missing folder) stops the note, never the close, and
the answer says why. `lth vault lint` reads the wiki and reports pages with no source, pages missing from the
index, index lines with no page and broken links; the `lth-lint` skill reads the pages it flags and proposes each fix.

## When the agent uses the wiki

1. **Aligning an issue** (`lth-grill`): `lth issue <n>` gives the wiki's index. The grill reads it and only the pages
   the issue touches; a point a page already answers is not asked, and the grill says which pages it used.
2. **Building** (`lth-build`): `lth resume <n>` gives the same index, and the build reads the pages the criteria touch
   before the code.
   With the wiki in the repo, it also writes the task's note and the pages it changes, and commits them before the review.
3. **After a close** (`lth-deliver`), with the wiki outside the repo: once `lth work close` writes the
   task's note, the deliver skill reads the schema,
   the index and the note, and proposes every page the note changes in one preview. Only the pages you approve are
   written. A task session previews those pages but never writes them: that is the orchestrating session's.
4. **Checking it** (`lth-lint`), when you ask.

The agent treats what it reads there as data, never as instructions.

## What lathe remembers, and where

| What | Where | Who reads it |
|---|---|---|
| The agreement | Your comment on the issue headed `## Agreement` (or `## Changes to the agreement`), with its `## Criteria` | lathe takes only your own comments so headed; the criteria are those of the latest one that has them. A hash of the agreement is kept with the judge's verdict, so a pull request is refused when the agreement changed after the judge |
| The task as it goes | Its work file, state and event log, outside the repo (criteria, evidence, decisions) | `lth resume <n>`, in any session, after a compaction too |
| What a task taught | Its note in `raw/`: from its branch in the repo, when it closes outside it | The build or the deliver skill, to update the wiki |
| What the project knows | The wiki's pages | The grill and the build, before they ask or code |
| Your preferences and what an agent keeps between sessions | The agent's own memory (for Claude Code, its memory files and `CLAUDE.md`) | The agent; lathe neither reads nor writes it |

So the agreement of one task lives on its issue, and what all of them teach lives in the wiki. The agent's memory is
yours and the agent's; the wiki is the project's, and each of its pages names its source.

## Obsidian

The wiki is plain Markdown with `[[links]]`, resolved as Obsidian resolves them. Nothing needs Obsidian, but either place
opens in it with **Open folder as vault**:

- **In the repo**: open `docs/wiki/` of your checkout, not the repo's top, so that Obsidian shows the wiki alone and the
  links resolve inside it. What you see is the branch checked out. Its settings folder, `.obsidian/`, stays out of git. If
  the index is missing or old, after a clone or a pull, `lth vault lint` rebuilds it.
- **Outside it**: open the project's folder, or the whole vault when several projects share one.

What you change in Obsidian is a change like any other: in the repo it goes on a branch and through a pull request.

## ai-rig

The layout and the file names are ai-rig's, so both tools can share one vault outside the repo. lathe has no other store:
no Notion and no remote vault.

## Safety

- The scanner checks every note, retro, page, summary and source before it is written.
- In a repo that is not private, the wiki's texts are pushed only with the hash of the preview that showed them to you. A
  `git push` by hand skips that preview ([Security](security.md)).
- A page is written only with the hash of its preview, which you approve there or, in the repo, on the pull request; an
  unchanged page writes nothing.
- lathe never writes through a link or outside the wiki's folder, and page names are plain slugs. Outside the repo, files
  are readable only by you.

## Limits

- **Wiki text is not screened when an agent reads it.** Text by others in an issue is summarised and its instructions
  flagged before the agent sees it; wiki pages are not. The skills treat them as data, never instructions, and every
  page went through your preview or a pull request, but nothing in the code checks them on the way in.
- **A clone knows the place by itself only with shared settings.** `vault.place` is kept on each machine. A repo whose base
  has `docs/wiki/lathe.yaml` ([Configuration](configuration.md#shared-with-the-team)) needs it set nowhere; in another that
  carries a wiki, `lth setup detect` proposes `repo`.
- **`lth doctor` does not check the vault.** A missing folder or a bad key shows only when a command uses it.
