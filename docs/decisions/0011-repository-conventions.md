# 0011. Repository conventions: git and language

- Status: accepted · 2026-12-14 · changelog amended by ADR 0022 · the language of published text amended by ADR 0033 · the project site's languages amended by ADR 0040

## Context
lathe is developed the way it will make agents work elsewhere, with the conventions ai-rig settled
on for itself.

## Decision
- `main` is the trunk and always usable. Nobody but the user pushes or merges into it. The only
  exception is the first commit of the repo, which has nothing to branch from.
- One short-lived branch per issue: `<type>/<issue>-<slug>` (`feat/12-repo-identity`).
- Every change reaches `main` through a GitHub pull request that closes its issue (`Closes #N`). CI
  runs on the pull request; the user reviews and merges once it is green.
- Conventional Commits, lower case, with the component as scope when there is one (`feat(gate): …`,
  `fix(git): …`; the components are the `area/*` labels). No `Co-Authored-By` or other attribution
  trailers.
- A commit subject of at most 72 characters; more explanation goes in a brief body (at most 10
  lines) after a blank line. lathe's hook checks an agent's commits for it; a repo sets its own
  limits with `git.subject_max` and `git.body_max_lines`.
- `CHANGELOG.md` is updated under `Unreleased` in the same change, in the Keep a Changelog format.
- Versions are annotated SemVer tags (`v0.1.0`). No per-version branches.
- Everything in the repo is English: code, commits, branches, issues, pull requests and comments.
  Only the conversation with the user follows their language.
- Issues and pull requests are written as if the repo were already public: no private context.

## Consequences
- Single maintainer: no Git Flow, no `develop`.
- The deliver skill automates branch, pull request and CI; the merge stays human.
