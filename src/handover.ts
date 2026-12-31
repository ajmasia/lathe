/**
 * `lth work handover <issue>` (ADR 0047): a task's criteria with their evidence, its decisions, its next step, its branch
 * and its commit, published on its issue through the scanner and the user's yes, with the branch pushed. The task is then
 * not built on this machine until it is taken back with `lth work take`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { Forge, Tracker } from "./contract.ts";
import { answeredQueued, openQueued } from "./decisions.ts";
import { eventsOf, scanPush, sendBranch } from "./deliver-push.ts";
import { recordEvent } from "./events.ts";
import { git } from "./git.ts";
import { gitFacts } from "./gitfacts.ts";
import { answeredLine, handoverOf, handoverText, queuedLine, sealText } from "./handover-text.ts";
import { repoIdentity } from "./identity.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { hashOf, mentionsInText, quoted, RECOVER, scan, secondReview } from "./publish.ts";
import { refuseInTaskSession } from "./sessions.ts";
import type { Ask } from "./subagent.ts";
import { appendEvent, nextStep, readState, refuseHandedOver, taskDir, taskFiles, type TaskState, writeState } from "./task.ts";
import { approvedWiki, wikiGate } from "./vault-push.ts";

/** Refuses a handover while the task's checkout holds work no commit has: it would stay on this machine, unsaid. */
function refuseUncommitted(cwd: string, task: TaskState): void {
  const worktree = task.worktree !== undefined && existsSync(task.worktree) ? task.worktree : undefined;
  const place = worktree ?? cwd;

  // Another branch's checkout holds nothing of the task.
  if (worktree === undefined && git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out !== task.branch) return;

  const status = git(place, "status", "--porcelain");

  if (!status.ok || status.out !== "")
    throw new LthError(
      `the checkout of task ${task.issue} has changes not committed, which a handover would leave behind`,
      `look at them in ${place}; commit or drop them, then hand the task over again`,
      3,
    );
}

/** What the user must hear when the branch under a stacked task is not on the remote: nobody else could review the task. */
function baseMissing(cwd: string, task: TaskState): string[] {
  if (task.base === gitFacts(cwd).base) return [];

  // 2 is git's answer for a remote that has no such branch; a remote that did not answer says nothing here.
  const { status } = spawnSync("git", ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${task.base}`], { cwd });

  return status === 2
    ? [
        `WARNING: this task goes on ${task.base}, which is not on the remote: whoever takes it up cannot review or judge it. Push or hand over the task of ${task.base} first.`,
      ]
    : [];
}

export function handOver(
  tracker: Tracker,
  cwd: string,
  home: string,
  ask: Ask,
  issue: string,
  opts: { approve?: string; force?: boolean; forge?: Pick<Forge, "name" | "visibility"> } = {},
): Result {
  refuseInTaskSession(cwd, "lth work handover");

  const repo = repoIdentity(cwd).id;
  const dir = taskDir(repo, issue);
  const task = readState(dir);

  if (!task) throw new LthError(`no task for ${issue}`, `start it with lth work start ${issue}`, 3);

  refuseHandedOver(task);

  if (["new", "blocked", "done"].includes(task.state))
    return act(
      `the task is ${task.state}: a task is handed over once aligned, and not while blocked or done`,
      task.state === "done" ? "nothing to hand over" : `${nextStep(task)}; then hand it over`,
    );

  if (tracker.readOnly) throw new LthError(`${tracker.name} is read-only`, "publish through a tracker that can write");

  refuseUncommitted(cwd, task);

  const commit = git(cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${task.branch}`).out;

  if (commit === "") throw new LthError(`the branch ${task.branch} is not here`, "bring it back, then hand the task over again", 3);

  const { work } = taskFiles(dir);
  // A doubt the user has not answered goes along even when its line was changed or removed.
  const gone = openQueued(dir)
    .filter((q) => q.gone)
    .map(queuedLine);
  // And what the user answered goes along as lathe recorded it, whole.
  const answered = answeredQueued(dir).map(answeredLine);
  const handover = handoverOf(task, existsSync(work) ? readFileSync(work, "utf8") : "", commit, { gone, answered }, nextStep(task));

  if (handover.criteria.length === 0)
    return act("the work file has no criteria to hand over", `write them in the ## Criteria section of ${work}, then hand it over again`);

  const text = handoverText(handover);
  const force = opts.force === true;
  const again = `lth work handover ${quoted(issue)}`;
  const { findings, warning } = scan(text, cwd, home, "the handover");

  if (findings.length > 0)
    return act(
      `This handover would publish ${findings.map((f) => `${f.kind} in ${f.where}`).join("; ")}`,
      `${RECOVER} Its text comes from ${work}.`,
    );

  const pushed = scanPush(dir, task, cwd, home, again);

  if (pushed.refused) return pushed.refused;

  // The texts of a wiki others may read leave with this push too: one preview and one yes for both (ADR 0046).
  const approved = approvedWiki(eventsOf(dir));
  const shown = wikiGate(cwd, task, commit, approved, force, { forge: opts.forge, ...(opts.approve === undefined ? { ask } : {}) });
  const wiki = shown.stop?.data as { wiki: unknown[]; visibility: string; review?: unknown; hash: string } | undefined;

  if (shown.stop && !wiki) return act(shown.stop.error!, `see git log, then ${again}`);

  const hash = hashOf(tracker.name, repo, issue, JSON.stringify({ handover: text, force, ...(wiki ? { wiki: wiki.hash } : {}) }));
  const inText = tracker.textMentions ? mentionsInText(text) : [];
  const preview = {
    tracker: tracker.name,
    repo,
    issue,
    text,
    push: { branch: task.branch, commit, force },
    ...(wiki ? { wiki: wiki.wiki, wikiReaders: wiki.visibility, ...(wiki.review ? { wikiReview: wiki.review } : {}) } : {}),
    ...(inText.length > 0 ? { mentionedInText: inText } : {}),
    hash,
  };
  // Before the yes nothing was pushed: a scanner that failed is not said as a push that went.
  const unchecked =
    pushed.unscanned !== undefined && opts.approve !== hash ? `${pushed.unscanned} it did not check the branch.` : pushed.warning;
  const warnings = [warning, unchecked, ...baseMissing(cwd, task)].filter((w) => w !== undefined);

  const warned = (more: string[] = []) => {
    const all = [...warnings, ...more];

    return all.length > 0 ? { warning: all.join(" ") } : {};
  };

  if (opts.approve === undefined) {
    const review = secondReview(tracker, text, cwd, ask);

    return act(
      `preview: show the user this exact text${review ? ", the second review (its findings, or that it did not run)" : ""}, the branch it pushes${wiki ? ", each text of its wiki the push would publish (wiki; superseded: only in its history)" : ""}${inText.length > 0 ? ", who it notifies" : ""} and that the task is then not built here until taken back; hand it over only after their OK`,
      `after the user's OK: ${again}${force ? " --force" : ""} --approve ${hash}`,
      {
        ...preview,
        ...(review ? { review } : {}),
        ...warned(
          review && !review.ran
            ? [`WARNING: the second review did not run (${review.reason}); nobody but the scanner checked this text.`]
            : [],
        ),
      },
    );
  }

  if (opts.approve !== hash)
    return act("the task, its work file or its branch changed since the preview, so nothing was published", `preview it again: ${again}`, {
      ...preview,
      ...warned(),
    });

  const gate = wiki ? wikiGate(cwd, task, commit, approved, force, { forge: opts.forge, approve: wiki.hash }) : { ids: [] };

  if (gate.stop) return act("the wiki's texts changed since the preview, so nothing was published", `preview it again: ${again}`);

  const { ids } = gate;

  // The branch first: a handover must never name a commit nobody else can fetch.
  const failed = sendBranch(cwd, task, commit, force, again);

  if (failed) return failed;

  appendEvent(dir, { event: "pushed", branch: task.branch, sha: commit, force, via: "handover", ...(ids.length > 0 ? { wiki: ids } : {}) });

  const { url } = tracker.comment(issue, text);
  const at = new Date().toISOString();
  const next: TaskState = { ...task, handedOver: { at, commit, url, hash: sealText(text) }, updatedAt: at };

  writeState(dir, next);
  appendEvent(dir, { event: "handed-over", commit, url });

  try {
    recordEvent(cwd, { event: "published", kind: "comment", tracker: tracker.name, issue, hash, url });
  } catch (e) {
    warnings.push(`published, but not recorded in the event log (${e instanceof Error ? e.message : String(e)})`);
  }

  return done({ task: next, url, branch: task.branch, commit, next: nextStep(next), ...warned() });
}
