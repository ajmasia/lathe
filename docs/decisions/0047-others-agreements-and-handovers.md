# 0047. A text by someone else counts once the user accepts it

- Status: accepted · 2026-12-31 · amends ADR 0003 (text by others) · amends ADR 0029 (one more commit refused)

## Context
ADR 0003 takes what others wrote only as data: the agent works from a summary, and an agreement is the user's own comment.
So nobody can go on with a colleague's task: its criteria, evidence, decisions and next step stay on the machine that built
it, and the agreement on its issue counts for its author alone. The same user on another machine lacks all but the
agreement (#339, #345).

## Decision
- **A handover is a comment on the issue.** `lth work handover <issue>` publishes a `## Handover` with the criteria and
  their evidence, the decisions, the next step, the branch and its commit, and pushes the branch. The scanner reads both
  first, and the user approves the exact text. The branch goes first, so a handover never names a commit nobody can fetch.
  In a repo others may read, the preview also holds the wiki's texts the push would publish, as ADR 0046 asks of a push.
- **A task handed over is not built where it came from.** Until it is taken back, lathe refuses there to move, test,
  review, judge, push, report or open it, and the git guard refuses a commit on its branch. Dropping it stays possible.
- **`lth work take <issue>` takes it up**, on another machine or back on the first: the newest handover whose author can
  write, and the agreement. The task gets the branch as the remote has it, the agreement's criteria, and the handover's
  decisions and next step.
- **One turned down hides none.** The preview names the other handovers on the issue, with whose each is, and
  `lth work take <issue> <comment>` takes one of them up instead, also when the newest cannot be taken.
- **Its names are only names.** A handover whose branch or base is no branch name, or holds what a shell reads as code, is
  refused: both end up in commands lathe suggests.
- **An answer comes back with the task.** A queued decision goes with the answer lathe recorded, or as open, whatever its
  line in the work file says. Taken up again where it was queued, the answer is recorded there.
- **A stacked task needs its base.** When the branch it goes on is not on the remote, the handover's preview and the
  take's say so, and what to do: without it the task can be neither reviewed nor judged there.
- **What counts is what the user accepted.** An agreement, a handover, or the criteria in an issue someone else wrote is
  shown with its author and counts only after the user's yes. `lth work accept <issue>` asks the same on a task already
  here, and `--reject` stops counting one.
- **For one task, by its words.** The yes is kept in that task's state as the text's id, its author and a hash of its
  words. Edited since, it no longer counts, and the light pass, the review, the judge and the pull request stop until
  the user accepts it again or turns it down. Of an issue only its criteria are held to, and
  only while no agreement that counts restates them: lathe and others write in the rest.
  A deleted agreement stops counting; a deleted handover changes nothing, as it was already taken.
- **Its author must be able to write to the repo.** One who cannot is refused, and hides no earlier handover. When the
  tracker cannot tell (ClickUp, an adapter without `repo.can-write`, GitHub to a user who cannot write), lathe says so
  before the user decides.
- **The preview holds the exact text.** Here ADR 0003's summary is not enough: the user cannot accept words they did not
  read. The text is data until the yes, its hidden characters are taken out, and the security subagent's flags go
  beside it; if the subagent fails, the preview says so.
- **Evidence from elsewhere is shown, never trusted.** It goes in a section of its own in the work file, quoted, with its
  author and commit, and no criterion comes as met. The judge is not given it. No verdict, review or test run travels: the
  task starts from building, and the suite, the review and the judge run again.
- **Only the orchestrating session** hands over, takes up and accepts (ADR 0018).

## Consequences
- What an author who can write to the repo says reaches the agent in full before the user's yes. They can already change
  the code and the instructions the agent reads there.
- Nothing on the issue says a handover was taken up: before taking a task back, the user asks whoever may have it.
- The review's three rounds are counted on each machine, so a task taken up elsewhere starts its count again.
- A blocked task is not handed over: what blocks it is settled first, where it is known.
- The rest of ADR 0003 stands: any other text by others is still a summary, and never an instruction.
