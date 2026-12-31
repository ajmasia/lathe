# 0045. The index of a wiki in the repo is rebuilt, not committed

- Status: accepted · 2026-12-31 · builds on ADR 0043

## Context
ADR 0043 lets a project keep its wiki in the repo, with each task's note and pages in its own pull request. The wiki's
`index.md` and `log.md` get a line per page written, so two tasks open at once both add a line at the end of the same two
files. Git calls that a conflict, and the forge does not merge the second pull request until someone resolves it. lathe
runs tasks in parallel, so this would happen on nearly every one, and each time the branch would need a rebase, a forced
push and its review again.

## Decision
- **Each write of a page leaves a file of its own**, `wiki/.entries/<time>-<page>-<id>.md`, with the page's index line and
  its log line. These are committed with the page. Two branches never write the same one, so git merges them alone.
- **`index.md` and `log.md` are rebuilt from those files**, in the order of their time, each time lathe reads or writes
  the wiki: `lth issue`, `lth resume` and `lth vault`. The folder's `.gitignore` leaves both out of git.
- **A rebuilt file ends with a comment that says so**, and lathe never takes one for more than its entries say. Git does
  not take it away when the checkout changes branch, and it may hold a line whose entry was removed, so it is always
  rebuilt, or removed when there are no entries.
- **A wiki copied into the repo keeps its index and its log**: those without the comment, as any write outside leaves them.
  The first write in the repo copies them to `wiki/.entries/0-index.md` and `0-log.md`, where the rebuild starts from, and
  removes the entries they already count. A read leaves them as they are.
- **Outside the repo nothing changes**: `index.md` and `log.md` are the files themselves, with no entries.
- A page that two branches both change is still a conflict: its text needs a person or an agent to read both.

## Consequences
- What an agent reads and what `lth vault lint` checks are the same in both places.
- On the forge's site, and in a clone where lathe has not run, there is no index: the pages, the notes and the entries
  are there to read, plain Markdown, and the wiki's `AGENTS.md` says so.
- An edit by hand of `index.md` in the repo is lost at the next rebuild. A line is changed by writing its page again, or
  taken out by removing its entry.
- Copying a wiki out of the repo takes its index along only once lathe has rebuilt it there. Its entries go with it: one
  copied back without them, and with no page written outside, loses its index and its log. A text taken out staying out
  matters more than that.
