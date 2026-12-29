/** `lth pr ready`: the task's draft made ready for review, with the reviewers the user approves (#226). */
import { existsSync } from "node:fs";
import type { Forge, Tracker } from "./contract.ts";
import { prRisk } from "./deliver-pr.ts";
import { currentTask } from "./deliver-push.ts";
import { askedReviewers, ownersAsked, proposeReviewers, requestApproved, reviewerFlags } from "./deliver-reviewers.ts";
import { baseCommit } from "./deliver-template.ts";
import { git } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { specHash, verdictGate } from "./judge.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { hashOf, quoted } from "./publish.ts";
import { reviewGate } from "./review-gate.ts";
import { LENSES } from "./review.ts";
import { appendEvent, type TaskState } from "./task.ts";

/**
 * Why the commit the pull request carries may not go to reviewers, or undefined: the lenses of its tier and the judge
 * must have passed on it, as when it opened. The task's state cannot say so: a commit pushed around lth leaves it in review.
 */
function headProblem(
  tracker: Tracker,
  cwd: string,
  dir: string,
  task: TaskState,
  head: string,
  { files, lenses }: Pick<ReturnType<typeof prRisk>, "files" | "lenses">,
): string | undefined {
  const spec = specHash(tracker, task.issue);
  const reviewed = reviewGate(dir, task.issue, head, spec, files ? lenses : LENSES);

  if (reviewed.problem) return reviewed.problem;

  const checkout = task.worktree && existsSync(task.worktree) ? task.worktree : cwd;

  return verdictGate(dir, task.issue, head, spec, { checkout, base: task.base }).problem;
}

/**
 * `lth pr ready [<issue>] [--reviewer <login>]... [--approve <hash>]`: without `approve`, what would change (the
 * draft turned ready, who is asked to review) with the reviewers lathe proposes, and its hash; exit 3, nothing
 * changed. With the approved hash, the draft is made ready, then its reviewers are asked. On a pull request that is
 * no draft it only asks the reviewers given, as when the forge refused one the first time.
 */
export function readyPr(
  forge: Forge,
  tracker: Tracker,
  opts: { issue?: string; reviewers?: string[]; approve?: string },
  cwd: string,
): Result {
  const { dir, task } = currentTask(cwd, opts.issue);
  const pr = forge.pullRequest(task.branch);

  if (!pr) return act(`${task.branch} has no pull request`, `open it with lth pr create ${quoted(task.issue)}`);

  if (pr.state !== "open") return act(`the pull request #${pr.number} is ${pr.state}: only an open one is made ready`, "leave it as it is");

  // Back in building (a CI fix) or never adopted: its commits have not passed the gates.
  if (task.state !== "in_review")
    return act(
      `the task is ${task.state}: its pull request is made ready once it is in review`,
      `finish its build, then lth pr create ${quoted(task.issue)} takes it back to review`,
    );

  // Another base makes it another change, which nobody approved (#248). Said, never moved back from here.
  if (pr.base !== task.base)
    return act(
      `the pull request #${pr.number} goes into ${pr.base}, and its task into ${task.base}`,
      `tell the user: they set its base back to ${task.base} on the forge; or, when ${task.base} is another task's branch, merged already, closing that task (lth work close) moves this one's base`,
    );

  if (!/^[0-9a-f]{40,64}$/.test(pr.headSha))
    throw new LthError(`${forge.name} did not say which commit the pull request carries`, "this is a problem of the adapter");

  const reviewers = askedReviewers(forge, opts.reviewers);
  // A forge that does not say whether it is a draft is asked to make it ready all the same.
  const draft = pr.draft !== false;

  if (!draft && reviewers.length === 0)
    return act(
      `the pull request #${pr.number} is no draft: it is ready for review already`,
      "to ask someone to review it, add --reviewer <login>",
    );

  // A commit that is not even here was never reviewed here, and its files could not be read.
  const change = git(cwd, "cat-file", "-e", `${pr.headSha}^{commit}`).ok ? prRisk(forge, cwd, task, pr.base, pr.headSha) : undefined;
  const problem = change ? headProblem(tracker, cwd, dir, task, pr.headSha, change) : "that commit is not in this checkout";

  if (!change || problem)
    return act(
      `the pull request #${pr.number} carries ${pr.headSha.slice(0, 7)}, which cannot go to reviewers yet: ${problem}`,
      `fetch the branch and look at what it carries with the user; the lenses of its tier and then the judge run on that commit, then lth pr create ${quoted(task.issue)}`,
    );

  const repo = repoIdentity(cwd).id;
  const at = { number: pr.number, url: pr.url };
  const hash = hashOf(forge.name, repo, `ready #${pr.number} ${task.branch}`, JSON.stringify({ head: pr.headSha, draft, reviewers }));
  const again = `lth pr ready ${quoted(task.issue)}${reviewerFlags(reviewers)}`;

  if (opts.approve === undefined) {
    const files = change.risk.areas.flatMap((a) => a.files);

    return act(
      `preview: show the user that ${draft ? "this draft would be ready for review" : "this pull request stays as it is"}, who would be asked to review it (reviewers), and who else could be, each with where they come from (proposedReviewers); ${draft ? `${ownersAsked(forge)}; ` : ""}do it only after their OK`,
      `after the user's OK: ${again} --approve ${hash}; for other reviewers, preview it again with a --reviewer for each`,
      {
        forge: forge.name,
        repo,
        pr: at,
        draft,
        reviewers,
        ...proposeReviewers(forge, cwd, baseCommit(forge, cwd, pr.base, pr.headSha), files),
        hash,
      },
    );
  }

  if (opts.approve !== hash)
    return act("the pull request or its reviewers changed since its preview, so nothing was done", `preview it again: ${again}`);

  if (forge.readOnly) throw new LthError(`${forge.name} is read-only`, "make it ready through a forge that can write");

  if (draft) forge.markReady(pr.number);

  const asked = requestApproved(forge, pr.number, reviewers, task.issue);

  appendEvent(dir, { event: "pr-ready", number: pr.number, url: pr.url, hash, draft, reviewers: asked.reviewers ?? [] });

  return done({ pr: at, readied: draft, ...asked });
}
