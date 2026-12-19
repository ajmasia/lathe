---
name: lth-split
description: Splits a feature too large for one pull request, after the grill and on the user's yes - writes its spec as a comment on the parent issue and slices it into child issues with their criteria and blockers, all through the user's preview. Use when the grill proposes splitting an issue and the user agrees, or when the user asks to spec, slice or split a feature.
---

# Split

A feature too large for one pull request goes through lathe as a split feature (ADR 0020, way 2): a
spec on its parent issue and child issues sliced from it, each child built as a task of its own. The
grill hands over here once the user says yes to splitting; it runs where the user talks.

## 1. The spec

Write the spec in product language (what the user sees and can do, what is out, the blockers) to a
file outside the repo (a new temporary file, `mktemp`), headed `## Spec`, and say in it how the
feature is split: the children in order, and which needs which. Publish it on the parent with
`lth comment <parent> --body-file <file>`: the first call is the preview (show the user the exact text
and the second review's findings, or that it did not run); after their OK, run it again with
`--approve <hash>`. Without a `hash`, the scanner stopped it: say what it found, reword the spec
without it and preview again; never add anything to the scanner's allow list. The spec is the
agreement for every child.

## 2. The slice

Slice the spec into children, each one pull request that can be reviewed apart, in the order they are
built. For each, write its body to a file of its own:

- It starts with `Part of #<parent> (see its spec).`
- Then `## Problem`, `## Proposal` and `## Criteria`, each criterion one checkable line (`- [ ] …`).

Show the user every child in one message: its title, its labels (one `type/*`, its `area/*`), its
parent, its blockers (another child, by its place in the order, or an issue that already exists) and
its exact body. Their OK covers the batch; a correction comes back as a new batch.

## 3. Create them

After the OK, in the order of the slice:

1. Preview each child with `lth issue create --title <t> --body-file <file> --label <l>...
   --parent <parent>`, adding `--blocked-by <n>` for a blocker that already exists. Each preview gives
   its own hash: run the same command with `--approve <hash>`. A refusal (an unknown label, a blocker
   the tracker cannot link, a finding of the scanner) is shown to the user, and that child is fixed and
   shown again.
2. Once every child exists, record the blockers between them, which had no number before:
   `lth issue block <child> --by <blocker>`. It changes directly; an exit 3 with a `hash` is a tracker
   that keeps blockers only as `Blocked by #N` lines in the body, which the batch did not show: show the
   user the lines `added` and `removed`, and after their OK run it again with `--approve <hash>`.
3. Read the parent with `lth issue <parent>`: its `relations` list the children. Tell the user each
   child's number, title and blockers.

## 4. The parent

The parent is not built: its children are, each started with `lth work start <child>` and grilled
against the spec, in order. A parent already started as a task is left as it is.

## Rules

- Nothing is published or created without the user's OK; one OK covers the batch they were shown.
- Never write anything in the repo.
