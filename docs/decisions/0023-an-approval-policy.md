# 0023. An approval policy: the user approves what is new, lathe reports what derives from it

- Status: accepted · 2026-12-19 · amends ADR 0003 · its exceptions amended by ADR 0024

## Context
ADR 0003 makes the user's preview the fourth piece of security: nothing is published before the user
has seen it. In practice each task asks for five or six approvals: the issue, the agreement, the pull
request, sometimes an unblock, the closing summary and `lth install` after the merge. Each one waits
until the user is there, so a batch of tasks stops many times, though some of what is approved
derives from something the user already approved: a closing summary only follows a pull request the
user merged, and `lth install` only copies the base the user merged into.

## Decision
- **The approval policy is a repo setting**: `approvals`, `all` or `policy`, in the repo's config
  outside the repo (ADR 0002). `all`, the default, asks for everything, as before. Any other value is
  refused when set and when read, and `lth doctor` shows which one the repo uses. There is no
  user-level setting.
- **The user approves**, in both modes: a new issue, a task's agreement and any change to it, each
  pull request, an unblock, a force push, and anything a task session leaves pending.
- **With `policy`, lathe publishes without asking, then reports what it did**:
  - the **closing summary** of a task, but only when the forge itself says its pull request is merged.
    It still goes through the scanner and, on a destination other people read, the second review
    (ADR 0003, pieces 2 and 3). A finding of either, a scanner that failed, or a second review that
    did not run sends it through the preview as before. What is posted is recorded in the task's event
    log, and the answer gives its URL and says it went out by policy, so the orchestrating session
    tells the user;
  - **`lth install` from the base after a merge**: the deliver and orchestrate skills run it and say
    so. With `all` they ask first.
- This amends ADR 0003's fourth piece for these two kinds only: the user sees them after, not before.
  Every other publication keeps its preview.

## Consequences
- A batch of tasks no longer stops for a closing summary or an install once the user has merged.
- A change to an agreement that only narrows or clarifies it still asks: telling it from one that
  widens the scope is the agent's judgement, not a rule lathe can check. It can join the policy when
  such a rule is found.
- A new kind joins the policy only through a record like this one, and only when it derives from
  something the user approved and lathe can check that it does.
