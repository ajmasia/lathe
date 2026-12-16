/**
 * The orchestrating session and the task sessions (ADR 0017): publishing refuses inside a task's
 * worktree, a task session ends at built with a report sealed with its HEAD, and the orchestrating
 * session works on a task in its worktree from the main checkout, accepting only a fresh report.
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { git, mainWorktree } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { readVerdict } from "./judge.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { LENSES, readReview } from "./review.ts";
import { appendEvent, readState, section, taskDir, taskFiles, taskOfBranch, type TaskState } from "./task.ts";
import { listTasks } from "./worktree.ts";

/** What a task session leaves for the orchestrating session when it ends at built. */
export interface TaskReport {
  issue: string;
  head: string;
  at: string;
  criteria: { text: string; met: boolean }[];
  evidence: string;
  verdict: { round: number; criteria: { n: number; criterion: string; verdict: string }[] };
  review: { lens: string; round: number; findings: number }[];
  decisions: string;
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

const inside = (path: string, folder: string) => {
  const rel = relative(real(folder), real(path));

  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

export const reportFile = (dir: string) => join(dir, "report.json");

/** The open task whose worktree holds `cwd`, if any. */
export function taskSessionOf(cwd: string): string | undefined {
  const { id } = repoIdentity(cwd);

  return listTasks(id).find(({ task }) => task.state !== "done" && task.worktree && inside(cwd, task.worktree))?.task.issue;
}

/** Refuses `what` inside a task's worktree: publishing is the orchestrating session's (ADR 0017). */
export function refuseInTaskSession(cwd: string, what: string): void {
  const issue = taskSessionOf(cwd);

  if (issue === undefined) return;

  const main = mainWorktree(cwd);

  throw new LthError(
    `${what} publishes, and this is the session of task ${issue}: publishing runs from the orchestrating session`,
    `end this task at built with lth work report ${issue}; the orchestrating session runs it from ${main ?? "the main checkout"}`,
    3,
  );
}

/**
 * Where a command works on `task`: its worktree, when the task has one and the command runs outside
 * it (the orchestrating session), after checking the task's report is sealed with the branch's HEAD;
 * else `cwd` itself.
 */
export function checkoutFor(cwd: string, dir: string, task: TaskState): string {
  if (!task.worktree) {
    const branch = git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out;

    if (branch !== task.branch)
      throw new LthError(`this checkout is on ${branch || "(detached)"}, not ${task.branch}`, `check out ${task.branch} first`, 3);

    return cwd;
  }

  if (!existsSync(task.worktree))
    throw new LthError(
      `the worktree of task ${task.issue} is gone (${task.worktree})`,
      `build it again with lth work start ${task.issue} --worktree, and report from its session`,
      3,
    );

  if (inside(cwd, task.worktree)) return cwd;

  // Every git step reads the worktree's HEAD: it has to be the branch that is pushed.
  const on = git(task.worktree, "symbolic-ref", "--quiet", "--short", "HEAD").out;

  if (on !== task.branch)
    throw new LthError(
      `the worktree of task ${task.issue} is on ${on || "a detached HEAD"}, not ${task.branch}`,
      `check out ${task.branch} in ${task.worktree}, from the task's session`,
      3,
    );

  // What is pushed is the branch, whatever the worktree has checked out.
  const problem = reportProblem(dir, task, git(task.worktree, "rev-parse", `refs/heads/${task.branch}`).out);

  if (problem) throw new LthError(problem.error, problem.hint, 3);

  return task.worktree;
}

/** Why the task's report cannot be accepted for `head`, or nothing when it can. */
export function reportProblem(dir: string, task: TaskState, head: string): { error: string; hint: string } | undefined {
  const report = readReport(dir);
  const again = `the task's session reports again: lth work report ${task.issue}`;

  if (!report)
    return {
      error: `task ${task.issue} has no report from its session`,
      hint: `the task's session ends at built with lth work report ${task.issue}`,
    };

  if (report.head !== head)
    return {
      error: `the report of task ${task.issue} is for ${report.head.slice(0, 7)}, and the branch is at ${head.slice(0, 7)}`,
      hint: again,
    };

  return undefined;
}

export function readReport(dir: string): TaskReport | undefined {
  if (!existsSync(reportFile(dir))) return undefined;

  try {
    return JSON.parse(readFileSync(reportFile(dir), "utf8")) as TaskReport;
  } catch {
    throw new LthError(`${reportFile(dir)} is not valid JSON`, "only lth writes it: report again");
  }
}

/**
 * `lth work report [<issue>]`: the task session's end at built, written in the task's folder: its HEAD,
 * the criteria and their evidence, the judge's verdict, the review's rounds and the open decisions.
 * Refused while the verdict or a lens is missing or for another commit.
 */
export function reportTask(cwd: string, issue?: string): Result {
  const { id } = repoIdentity(cwd);
  const branch = git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out;
  const name = issue ?? (branch ? taskOfBranch(id, branch) : undefined);

  if (!name) throw new LthError(`no task has the branch ${branch || "(detached)"}`, "pass the issue: lth work report <issue>", 3);

  const dir = taskDir(id, name);
  const task = readState(dir);

  if (!task) throw new LthError(`no task for ${name}`, `start it with lth work start ${name}`, 3);

  if (branch !== task.branch)
    return act(`this checkout is on ${branch || "(detached)"}, not ${task.branch}`, "report from the task's own checkout");

  // Delivering: pushed once, then changed in its session (a rebase, a fix), as the judge and the review allow.
  if (!["built", "delivering"].includes(task.state))
    return act(`the task is ${task.state}: a task session reports at built`, `lth resume ${name} says how to get it built`);

  const head = git(cwd, "rev-parse", "HEAD").out;
  const verdict = readVerdict(dir);

  if (!verdict || verdict.head !== head) return act("the judge has not judged this commit", `judge it first: lth judge ${name}`);

  const review = LENSES.map((lens) => ({ lens, sealed: readReview(dir, lens) }));
  const stale = review.find((r) => !r.sealed || r.sealed.head !== head);

  if (stale)
    return act(`the ${stale.lens} review has not looked at this commit`, `review it first: lth review ${name} --lens ${stale.lens}`);

  const work = existsSync(taskFiles(dir).work) ? readFileSync(taskFiles(dir).work, "utf8") : "";
  const criteria = section(work, "Criteria")
    .split("\n")
    .filter((l) => /^\s*[-*]\s+\[[ xX]\]/.test(l))
    .map((l) => ({ text: l.replace(/^\s*[-*]\s+\[[ xX]\]\s+/, ""), met: /\[[xX]\]/.test(l) }));
  const report: TaskReport = {
    issue: name,
    head,
    at: new Date().toISOString(),
    criteria,
    evidence: section(work, "Evidence"),
    verdict: { round: verdict.round, criteria: verdict.criteria.map((c) => ({ n: c.n, criterion: c.criterion, verdict: c.verdict })) },
    review: review.map((r) => ({ lens: r.lens, round: r.sealed!.round, findings: r.sealed!.findings.length })),
    decisions: section(work, "Decisions"),
  };

  writeFileSync(reportFile(dir), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  appendEvent(dir, { event: "reported", head });

  return done({ report: reportFile(dir), head, next: "the orchestrating session delivers it" });
}
