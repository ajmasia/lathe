import type { Forge, Tracker } from "./contract.ts";
import { quoted } from "./publish.ts";
import { appendEvent, droppedTask, mergedTask, taskDir, tasksOn, writeState, type TaskState } from "./task.ts";

/**
 * What closing a task does beyond its own issue: the pull requests stacked on it retargeted (#161), and a
 * split parent closed once its children are merged (#165).
 */

/** The issue's children in the tracker, or none when it has none or they cannot be read. */
export function childrenOf(tracker: Tracker, issue: string): string[] {
  try {
    return tracker.relations(issue).children;
  } catch {
    return [];
  }
}

/**
 * After a merge, the tasks stacked on the merged branch go where it went (#161): each one's open pull
 * request is retargeted onto that base unless the forge already moved it, and its task's base follows.
 * A branch now behind its base is said to need a rebase, with its command; nothing is rebased or pushed.
 */
export function restack(forge: Forge, repoId: string, merged: { branch: string; base: string; headSha: string }) {
  return tasksOn(repoId, merged.branch)
    .filter(({ task }) => task.state !== "done")
    .map(({ dir, task }) => {
      // One stacked task the forge fails on does not hide the others: its base stays, so closing again retries it.
      try {
        return restackOne(forge, dir, task, merged);
      } catch (e) {
        return {
          issue: task.issue,
          from: merged.branch,
          retargeted: `not retargeted (${e instanceof Error ? e.message : String(e)}): close it again to retry`,
        };
      }
    });
}

function restackOne(forge: Forge, dir: string, task: TaskState, merged: { branch: string; base: string; headSha: string }) {
  const pull = forge.pullRequest(task.branch);
  let retargeted: string;
  // Where it goes: the merged base, or where the forge already moved its pull request.
  let to: string | undefined = merged.base;

  if (!pull || pull.state !== "open") retargeted = "no open pull request";
  else if (pull.base !== merged.branch) {
    retargeted = "already";
    to = pull.base;
  } else {
    try {
      forge.retarget(pull.number, merged.base);
      retargeted = "retargeted";
    } catch (e) {
      to = undefined;
      retargeted = `not retargeted (${e instanceof Error ? e.message : String(e)}): close it again to retry, or move it onto ${merged.base} on the forge`;
    }
  }

  appendEvent(dir, { event: "retargeted", from: merged.branch, to: to ?? null, retargeted, ...(pull ? { pr: pull.number } : {}) });

  if (to !== undefined) writeState(dir, { ...task, base: to });

  // The forge compares commits: the pull request's head, when it has one. The move is done by now: a
  // compare that fails only leaves the rebase unknown.
  let behind = 0;
  let unknown: string | undefined;

  try {
    behind = to !== undefined && pull ? (forge.compare(to, pull.headSha)?.behindBy ?? 0) : 0;
  } catch (e) {
    unknown = `unknown: ${e instanceof Error ? e.message : String(e)}; check whether ${task.branch} is behind ${to}`;
  }

  return {
    issue: task.issue,
    ...(pull ? { pr: pull.number } : {}),
    from: merged.branch,
    to: to ?? null,
    retargeted,
    ...(unknown ? { rebase: unknown } : {}),
    ...(behind > 0 && to !== undefined
      ? {
          rebase: {
            behindBy: behind,
            // From the forge's base, fetched, and from the merged pull request's last commit: the local
            // branches may lack what the forge got.
            command: `git fetch origin ${quoted(to)} && git rebase --onto ${quoted(`origin/${to}`)} ${quoted(merged.headSha)} ${quoted(task.branch)}`,
            detail: `${task.branch} is ${behind} commit(s) behind ${to}: tell its session; the rebase is never forced: push it with --force only on the user's yes`,
          },
        }
      : {}),
  };
}

/** The children given up with lth work drop, closed by the user's word and not merged: named when there are any. */
export function droppedOf(repoId: string, children: string[]): { dropped?: string[] } {
  const dropped = children.filter((c) => droppedTask(taskDir(repoId, c)));

  return dropped.length > 0 ? { dropped } : {};
}

/** The children whose issue is still open and whose pull request lth work close has not seen merged. */
export function notMerged(tracker: Tracker, repoId: string, children: string[]): string[] {
  return children.filter((c) => tracker.fetchIssue(c).state === "open" && !mergedTask(taskDir(repoId, c)));
}
