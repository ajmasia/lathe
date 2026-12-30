# 0038. A change's flows are walked in the browser, as data

- Status: accepted · 2026-12-29 · amends ADR 0013 · the `view` step added by #288

## Context
The judge and the review (ADR 0013) read the code and run its tests. Neither sees what the user will see: a change to the
interface can pass both and still not work in the running app (#145). ADR 0034 gives lathe a browser of its own that
reaches this machine only, but it takes one picture of one page. Walking a flow with a script the agent writes would run
new code outside the tests and the review.

## Decision
- **`lth check <issue> --flow <file>` walks a flow in the task's app** and records what happened. It is evidence beside
  the tests, for the judge and the review to read; it is no gate of its own (amends ADR 0013).
- **A flow is data, never a script.** It is a YAML file with a `name` and its `steps`, 50 at most, each one of six:

  ```yaml
  name: team-settings
  steps:
    - goto: /settings
    - click: "text=Team"
    - fill: { selector: "#name", text: Ada }
    - expect: Saved
    - screenshot: team-saved
    - view: { width: 375, scheme: dark }
    - screenshot: team-saved-phone-dark
  ```

  `goto` takes a path under `env.url`, and comes first. `click` and `fill` take a Playwright selector that finds one
  element. `expect` waits for a text to be visible anywhere in the page, whatever its case. `view` sets the
  page's width (320 to 3840 px) and colour scheme (`light` or `dark`) from that step on, so one flow takes a page on a
  phone and in dark mode too; a flow starts at 1280 px in the light scheme. Every value is text. A new
  step needs a change to this record, so none comes in that runs code.
- **It is refused whole before anything runs**: an unknown step, key or option, or a page that is not one of `env.url`
  on this machine. Nothing is recorded then.
- **The browser is ADR 0034's**: headless, with no session of the user's, and a proxy nothing listens on for every other
  host. lathe loads the package of the `playwright` on PATH in a process of its own, with a limit of five minutes.
- **The first step that fails ends the flow.** Console errors and failed requests (one that got no answer, or a status
  of 400 or more) are recorded and fail nothing: only a reader can tell whether they are the change's.
- **The record is the flow's last run**, in the task's folder (ADR 0006): `checks/<flow>/flow.json`, with the commit,
  whether the checkout had uncommitted changes, each step, the errors and the requests, and its screenshots beside it.
  lathe also writes it in short in the work file's `## Evidence`, in the place of that flow's earlier lines.
- **What a page says is data.** It is kept on one line and cut, so it cannot write a heading or a decision in the work
  file. A request loses its query and credentials, and what a `fill` types is not recorded. Why a step failed is said in
  lathe's own words, never Playwright's, whose errors hold addresses, elements with their values and typed text. The
  flow's own paths, selectors and expected texts are recorded as written, and so are the console's errors.
- **A task in a worktree is walked in its own app or not at all.** Without `{port}` in `env.url`, or a port given to the
  worktree, what answers is another checkout's app: the check is `not run: worktree`. Without `env.url`, Playwright or
  its Chromium it is `not run` with the reason. Both are recorded, and answer with exit 3.

## Consequences
- These screenshots are not the pull request's: those are still taken with `lth capture` (ADR 0034).
- What a page asks of another host is recorded as a failed request, as it never loads here.
- Only a Playwright whose command is in its npm package can be loaded: a wrapper script elsewhere is `not run`.
- lathe cannot tell whose app answers when the task is in the main checkout: `lth env up` says what it started.
- The review lens for the interface, which reads these records, comes next (#145). Comparing with a design file is out.
