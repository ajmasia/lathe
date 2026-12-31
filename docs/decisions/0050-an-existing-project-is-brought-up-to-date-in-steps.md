# 0050. An existing project is brought up to date in steps

- Status: accepted · 2026-12-31 · builds on ADR 0043 and ADR 0049

## Context
ADR 0043 and 0049 gave a project's wiki and its shared settings their places. Projects set up before keep the wiki in a
vault on one machine and every setting in one user's config. `lth setup upgrade` (#360) brings them over. Two things were
open: when the new place counts, as what goes in the repo waits for a pull request; and what becomes of the user's own
values, which win over the shared ones (ADR 0043) and would hide every later change of the team's.

## Decision
- **A wiki that goes into the repo moves in two steps.** The first leaves it, with its `lathe.yaml`, on a branch from the
  base, `chore/project-wiki`, made with no checkout. The old wiki stays in use. Once the base has the file, a second run
  changes over: it sets `vault.place` to `repo`. No branch, merged or not, changes it by itself for a user who has a wiki elsewhere.
- **What changed in the old place meanwhile is found by content, not by date**: a file whose text the repo's history never
  held. Those go on another branch, which starts at the commit that brought the wiki in, so that git merges them with what
  the repo changed since and says what conflicts. An older text of a page the repo changed is not one of them.
- **Outside the repo there is one step**: the copy is made whole beside its place, checked, then put there, and is in use at
  once.
- **On the change-over the values identical to the shared ones leave the user's settings**, on their yes. One that differs
  stays and wins, and so does a `git.base` that is not the default branch, as it says where the file is read from (ADR
  0049). The user's own commands among them count as accepted on that machine: they wrote them and saw them.
- **Where things stand is read each time**, from the repo, the wiki and the settings, not from a record of steps: a run cut
  short, a squashed merge or a colleague's upgrade leaves nothing to repair. The machine keeps only where the wiki was and went,
  what the user did not share, and the content of what was copied.
- **What the pull request's review changed stays changed.** A text that was copied and that the repo never held was corrected
  or taken out there: it is named, and never brought back.
  One that changed in the old folder too is left to the user, by name: no merge would show that it undoes the review.
- **A branch of lathe's with a page the base never had always counts as waiting**: the old wiki stays in use, or is not said to be
  removable, until that branch is merged or gone. From git alone, one merged with changes looks as one never merged, so the user deletes it
  to say that it is over; what only the old folder has is then named.
- **Two wikis of one project are never mixed.** When the base has a wiki that lathe did not copy from the user's, and theirs has a
  page it never held, lathe stops and changes nothing: the pages of one written over the other's would merge unseen, and which
  one is right is the team's to say. A copy is told by its pages in the base's history. A first build that mixed them
  (#344) was dropped for that.
- **What the user leaves out is remembered** on the machine, for the place they chose, until they ask to share it.
- **A setting that cannot be beside the team's is named, not written**: `forge` and `forge.required_checks` are one or the other in a
  file (#359). Sensitive paths add up, so the ones only the old file had join the user's.
- **A setting the old file shared and the new one lacks becomes the user's own**, so that nobody loses one by leaving it out;
  a command they had not accepted does not.
- **No file is removed**, and none is left out in silence. A finding of the scanner stops the move. Obsidian's settings and
  bin, a `.git` of the wiki's own, `.DS_Store` and what a `.gitignore` of the wiki's or of its vault names stay out of a repo, and the preview says so; to another folder they go as they are.
- **A repo others may read asks twice**, and the second preview holds every text with the second review (ADR 0046).
- **A link that names the wiki by its folder** (`[[my-repo/wiki/page]]`) is rewritten as `[[wiki/page]]` when the folder's name
  changes. One that leads to another project of the vault cannot be kept, and is named before the move.

## Consequences
- A pull request merged with changes on the forge asks the user to delete its local branch before the change-over.
- With the wiki going into the repo the user runs the command twice, with a merge between.
- A wiki whose notes hold paths of the machine cannot go into a repo until the user takes them out: old notes often do.
- A task open at the change-over gets its note on its own branch, which may not have the wiki yet; the preview names those tasks.
- Taking a wiki out of a repo stays by hand (docs/vault.md).
