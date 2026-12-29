# 0041. Plain requests are routed to lathe's skills by the hooks

- Status: accepted · 2026-12-29

## Context
lathe's work goes through its skills, and the agent picks one from its description. That usually works, but it is the
model's choice: a vague "start 42" could be worked on without the grill, and the user cannot tell which skill is at work.
Typing a skill's name after `/` is certain, but the user has to remember it. rsc-harness, one of lathe's sources, lets the
user talk as usual and routes the request.

## Decision
- **A session is told the routes.** In a repo with lathe's config, the session-start hook adds which skill each kind of
  work goes through, and asks the agent to name the skill in one line before it starts ("→ lth-grill: aligning #42 with
  you"), so a wrong pick shows at once.
- **A message gets a reminder.** The prompt's hook (ADR 0035, 0037) names the skill when the message asks, in English or
  Spanish, for work on an issue by its number: starting or aligning, building, splitting, several at once, delivering, or
  closing after a merge. Without an issue, or for an answer, a question or a negation, it adds nothing.
- **It matches text, never a model.** The patterns live in one module, `src/route.ts`; code, quoted lines and tagged
  blocks in the message are not read, and the reminder never repeats the message.
- **What could be an answer or a count is not a request.** "start with 2" or "run 3 in parallel" needs two digits, `#` or
  "issue" to count as one, and a bare "merged" gets nothing. Ids such as `PD-81175` are read only where the repo's tracker
  is not GitHub, never a standard's name such as SHA-256.
- **It is a hint.** It starts nothing and stops nothing, a skill already at work keeps leading, and on any failure the
  session or the turn starts as before. The gates (review, judge, previews, scanner) do not depend on it.
- **A task's own session is not routed**: it is told its task already (ADR 0018). Nor is a repo without lathe's config.
- **`/<skill>` forces a skill**, as before: a message that starts with `/` gets no reminder.

## Consequences
- The model may still pick wrongly; it now says so, and the user corrects it or types `/<skill>`.
- A wording the patterns do not know gets no reminder, only the routes of the session's start. A new one is a pattern and
  a line in its test.
- A session open since before lathe was updated has the reminders at once, and the routes from its next start.
- The routes take about 1 KB of each session's context, inside the cap the task's context already had.
