# 0034. A change to the interface comes with screenshots

- Status: accepted · 2026-12-29

## Context
A pull request that changes what the user sees is reviewed from its diff, which does not show it (#209). lathe does not
know which files are a repo's interface, and cannot take a picture of the running app. A picture is also the one thing
lathe would publish that its scanner (ADR 0003) cannot read.

## Decision
- **The rule**: a change that adds or changes user interface comes with screenshots of it in its pull request. It is
  not an option a task may skip.
- **`ui.paths` says which files are the interface**, as globs. Unset, a default set: components, `*.tsx`, `*.jsx`,
  `*.vue`, `*.svelte`, `*.css`, `*.scss`, `*.html` and templates. `lth resume` says whether the task's change touches one.
- **The browser is a headless Chromium of its own, run with Playwright**, never the user's browser nor one with their
  sessions. Playwright is found on the machine, as `gh` and `tmux` are, through its `playwright` command: it is not a
  dependency of lathe (ADR 0008). `lth doctor` says when it is missing.
- **Only the task's app on this machine is captured.** `lth capture` takes a page of `env.url`, refuses any other
  origin, and gives the browser a proxy nothing listens on for every host but this machine: a redirect elsewhere fails,
  and what a page asks of another host does not load.
- **Screenshots are kept in the task's folder**, outside the repo (ADR 0002, ADR 0006), one file per name. In the pull
  request they go as the forge's own attachments, never into the repo or onto a branch. A forge with no attachments is
  said, and nothing is published.
- **The user's review is the only check of an image.** The scanner cannot read one, so only local pages with the repo's
  test data are captured, and the user sees every screenshot in the pull request's preview and approves it. The
  preview's hash covers the images' bytes: a changed image needs a new preview.

The capture and `ui.paths` come first (#258). The attachments, the preview and the refusal of a pull request without
its screenshots come after, in the next part of #209.

## Consequences
- A page whose fonts, images or data come from another host is captured without them.
- A page that sends itself elsewhere with a script, once loaded, may come out blank: the user sees it in the preview.
- A machine that builds interface changes needs `npm install -g playwright && playwright install chromium`.
- `ui.paths` goes by a file's name, not by what changed in it: a component's test counts as interface under the default
  set. A repo narrows it by setting its own.
- Before-and-after pairs, GIFs and videos are out.
