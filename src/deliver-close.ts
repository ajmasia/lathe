import { recordOutcomes } from "./metrics-outcomes.ts";
import type { Forge, Tracker } from "./contract.ts";
import { createHash } from "node:crypto";
import { quoted, readBody, scan } from "./publish.ts";
import { publishComment } from "./publish-comment.ts";
import { appendEvent, droppedTask, mergedTask, taskDir, tasksOn, writeState, type TaskState, toDone } from "./task.ts";
import { approvals } from "./approvals.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownCommits } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { queuedRefusal } from "./decisions.ts";
import { retroProblem, writeNote } from "./vault.ts";
import { act, done, fail, type Result } from "./output.ts";
import type { Ask } from "./subagent.ts";
import { advance, currentTask, eventsOf } from "./deliver-push.ts";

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

/** Whether the task's log already holds an event with these fields. */
export function logged(dir: string, match: Record<string, unknown>): boolean {
  return eventsOf(dir).some((e) => Object.entries(match).every(([k, v]) => e[k] === v));
}

/** The closing note with the pull request's link, written in the task's folder; the link is added only when missing. */
function withPrLink(dir: string, file: string | undefined, url: string): string {
  const text = file ? readBody(file, "the summary") : "";
  const note = text.includes(url) ? text : `${text.trimEnd()}${text.trim() === "" ? "" : "\n\n"}Pull request: ${url}\n`;
  const out = join(dir, "closing-note.md");

  writeFileSync(out, note, { mode: 0o600 });

  return out;
}

/**
 * `lth work close <issue> [--summary-file <f>] [--retro-file <f>] [--approve <hash>]`: after the user merged
 * the pull request, the summary posted through the preview, the issue closed if still open, its status cleared
 * and the task done, its retro in the task's note. Running it again does nothing twice and says what it found.
 */
export function closeTask(
  forge: Forge,
  tracker: Tracker,
  issue: string,
  opts: { file?: string; approve?: string; retro?: string },
  cwd: string,
  home: string,
  ask: Ask,
): Result {
  const { dir, task } = currentTask(cwd, issue);
  // The retro goes to the vault: through the scanner before anything is closed, and shown in the summary's preview.
  const retro = opts.retro ? readBody(opts.retro, "the retro") : undefined;
  // A scanner that could not run in full is said wherever the retro is: in its preview and in the answer.
  let retroWarning: string | undefined;

  if (retro !== undefined) {
    const { findings, warning } = scan(retro, cwd, home, "the retro");

    retroWarning = warning;

    if (findings.length > 0)
      return fail(
        `the retro would write ${findings.map((f) => f.kind).join(", ")} to the vault`,
        "take it out of the retro and close again",
      );

    // Known before its preview: a retro the note cannot take is never asked to be approved.
    const problem = retroProblem(cwd, home, dir, task, retro);

    if (problem) return act(`the retro cannot reach the task's note: ${problem}`, "close without --retro-file, or fix the vault first");
  }

  const pr = forge.pullRequest(task.branch);
  // A split parent has no pull request of its own: it closes once every child is merged (#165).
  const children = pr ? [] : childrenOf(tracker, issue);
  const left = children.length > 0 ? notMerged(tracker, repoIdentity(cwd).id, children) : [];
  const open = queuedRefusal(dir, issue, pr?.state === "merged" || (children.length > 0 && left.length === 0));

  if (open) return open;

  if (children.length > 0) {
    // A parent is never built: a branch with commits of its own is a task's work, closed only through its pull request.
    const own = ownCommits(cwd, task.branch, task.base);

    if (own === undefined || own > 0)
      return act(
        `task ${issue} has ${own === undefined ? "a branch whose base is gone" : `${own} commit(s) of its own`}: it is closed through its pull request, not as a split parent`,
        `open its pull request (lth pr create ${quoted(issue)}), or drop the task: lth work drop ${quoted(issue)} --reason <why>`,
      );

    if (left.length > 0)
      return act(
        `${left.map((c) => `#${c}`).join(", ")} of ${issue}'s children ${left.length === 1 ? "is" : "are"} not merged yet`,
        `close the parent once every child is merged: lth run ${issue} --next says what is left`,
        { open: left },
      );

    // No merge stands for the user's consent here: the summary's preview does, so it is not optional.
    if (!opts.file)
      return act(
        `closing the split parent ${issue} needs its summary`,
        `lth work close ${quoted(issue)} --summary-file <file>: it is previewed first`,
      );
  } else if (!pr || pr.state !== "merged") {
    return act(
      `the pull request of ${task.branch} is ${pr ? pr.state : "not opened"}, not merged`,
      "close a task after the user merges its pull request",
    );
  }

  let summary: "posted" | "already" | "none" = "none";
  let summaryUrl: string | undefined;
  let policy = false;
  // A tracker apart from the forge knows nothing of the pull request: the closing note links it.
  const file = !pr || tracker.name === forge.name || tracker.readOnly ? opts.file : withPrLink(dir, opts.file, pr.url);

  // With nothing to post (a read-only tracker takes no summary), the retro has a preview of its own; a closing note
  // with the pull request's link is posted, and the retro is bound to its preview.
  if (retro !== undefined && !file) {
    const hash = createHash("sha256").update(`retro\0${issue}\0${retro}`, "utf8").digest("hex");

    if (opts.approve !== hash)
      return act(
        opts.approve === undefined ? "preview of the retro for the task's note" : "the approved hash is not this preview's",
        `after the user's OK: lth work close ${quoted(issue)} --retro-file ${quoted(opts.retro!)} --approve ${hash}`,
        { retro, hash, ...(retroWarning ? { retroWarning } : {}) },
      );
  }

  if (file) {
    const preview = publishComment(tracker, issue, file, undefined, cwd, home, ask);
    const hash = (preview.data as { hash?: string } | undefined)?.hash;
    const again = `lth work close ${quoted(issue)}${opts.file ? ` --summary-file ${quoted(opts.file)}` : ""}${opts.retro ? ` --retro-file ${quoted(opts.retro)}` : ""}`;

    if (!hash) return preview;

    // The user approves the summary and the retro together: one hash for both.
    const bound = retro === undefined ? hash : createHash("sha256").update(`${hash}\0${retro}`, "utf8").digest("hex");
    const shown = {
      ...preview,
      data: {
        ...(preview.data as object),
        hash: bound,
        ...(retro === undefined ? {} : { retro }),
        ...(retroWarning ? { retroWarning } : {}),
      },
    };

    if (logged(dir, { event: "summary-posted", hash })) {
      summary = "already";

      // The summary was approved before; a retro given now was not, and is shown first.
      if (retro !== undefined && opts.approve !== bound) return { ...shown, hint: `after the user's OK: ${again} --approve ${bound}` };
    } else {
      // ADR 0023: with policy, a clean preview of a merged pull request's summary is its own approval, once per task.
      policy =
        pr !== undefined &&
        opts.approve === undefined &&
        approvals(cwd) === "policy" &&
        cleanPreview(preview.data) &&
        // A retro the scanner could not check in full goes through the preview, as such a summary does.
        retroWarning === undefined &&
        !logged(dir, { event: "summary-posted" });

      if (opts.approve === undefined && !policy) return { ...shown, hint: `after the user's OK: ${again} --approve ${bound}` };

      // A hash for another text, or for the summary without its retro, approves nothing.
      if (!policy && opts.approve !== bound)
        return { ...shown, ok: false, code: 3, error: "the approved hash is not this preview's", hint: `preview it again: ${again}` };

      const posted = publishComment(tracker, issue, file, hash, cwd, home, ask);

      if (posted.code !== 0) return { ...posted, hint: `preview it again: ${again}` };

      summaryUrl = (posted.data as { url?: string } | undefined)?.url;
      appendEvent(dir, { event: "summary-posted", hash, ...(policy ? { policy: true, url: summaryUrl } : {}) });
      summary = "posted";
    }
  }

  // A tracker that says it is read-only is never written to: the user closes the issue by hand.
  const closed = tracker.readOnly ? `not closed: ${tracker.name} is read-only, close it by hand` : tracker.closeIssue(issue);
  let status = tracker.readOnly ? "not cleared: read-only tracker" : "cleared";

  if (!tracker.readOnly) {
    try {
      tracker.setStatus(issue, "");
    } catch (e) {
      status = `not cleared (${e instanceof Error ? e.message : String(e)})`;
    }
  }

  const wasDone = task.state === "done";
  // A pull request opened or merged outside lth is the task's too: the task goes through review to done.
  // A split parent goes to done from wherever it is: it is never built, its children were.
  const final = wasDone
    ? task
    : !pr
      ? toDone(dir, task)
      : !["built", "delivering", "in_review"].includes(task.state)
        ? task
        : advance(dir, task, ["built", "delivering", "in_review", "done"]);

  appendEvent(dir, { event: "closed", issue: closed, summary, status, ...(pr ? {} : { parent: true, children }) });

  // What became of each finding of the review, for lth metrics (#178): once, however often the task is closed.
  if (final.state === "done") recordOutcomes(dir);

  const stacked = pr ? restack(forge, repoIdentity(cwd).id, { branch: task.branch, base: pr.base, headSha: pr.headSha }) : [];

  // What was learned outlives the task: its note in the vault, when the repo has one.
  // Only once the task is done: a note written earlier would hold an unfinished task, and never be written again.
  const note =
    final.state === "done" ? writeNote(dir, final, cwd, home, pr?.url ?? task.url, retro) : { note: "not written: the task is not done" };

  if ("written" in note && note.written) appendEvent(dir, { event: "note-written", note: note.note });

  return done({
    issue: closed,
    summary,
    status,
    stacked,
    note,
    retro:
      retro === undefined
        ? "none: no --retro-file was given"
        : "written" in note && (note.written || note.retro === "added")
          ? "in the note"
          : `not in the note: ${"retro" in note && note.retro ? note.retro : "the note was not written"}`,
    ...(retroWarning ? { retroWarning } : {}),
    // ADR 0024: by policy the retro goes with the summary, unseen, so the answer names what it wrote and where.
    ...(policy && retro !== undefined ? { retroByPolicy: { text: retro, note: "note" in note ? note.note : null } } : {}),
    task: wasDone ? "already done" : final.state === "done" ? "done" : `left ${final.state}: only a task in review moves to done`,
    pr: pr ?? null,
    ...(pr ? {} : { children, ...droppedOf(repoIdentity(cwd).id, children) }),
    ...(summaryUrl ? { summaryUrl } : {}),
    ...(policy
      ? {
          byPolicy: true,
          told: `posted by the approval policy (ADR 0023) without a preview: tell the user what it posted${retro === undefined ? "" : ", and the retro (retroByPolicy) and the note it went to"}`,
        }
      : {}),
  });
}

/**
 * Whether a comment's preview leaves nothing for the user to weigh: no warning (a scanner or a second review that
 * did not run), no second review finding, and nobody it would notify.
 */
function cleanPreview(data: unknown): boolean {
  const preview = (data ?? {}) as {
    warning?: string;
    review?: { ran: boolean; findings?: string[] };
    notifies?: unknown;
    mentionedInText?: unknown;
  };

  if (preview.warning || preview.notifies || preview.mentionedInText) return false;

  return !preview.review || (preview.review.ran && (preview.review.findings ?? []).length === 0);
}
