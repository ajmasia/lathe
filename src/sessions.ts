/**
 * The orchestrating session and the task sessions (ADR 0017): publishing refuses inside a task's
 * worktree, a task session ends at built with a report sealed with its HEAD, and the orchestrating
 * session works on a task in its worktree from the main checkout, accepting only a fresh report.
 */
import type { Forge } from "./contract.ts";
import { openQueued } from "./decisions.ts";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { git, mainWorktree } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { carried, readVerdict } from "./judge.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { ESTIMATE, flowsMoved, lensPlan, readReview } from "./review.ts";
import {
  appendEvent,
  ELSEWHERE,
  headingLines,
  readState,
  refuseHandedOver,
  section,
  taskDir,
  taskFiles,
  taskOfBranch,
  type TaskState,
} from "./task.ts";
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
  /** What was done, in a few lines (ADR 0018). */
  summary: string;
  /** The pull request's draft: its title on the first line, then its description. */
  pullRequest: string;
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

/** The work file's own sections: a `##` heading of any other name belongs to the one above it. */
const WORK_SECTIONS = ["intent", "criteria", "evidence", ELSEWHERE.toLowerCase(), "decisions", "next", "summary", "pull request"];

/**
 * The work file's `## Pull request`: the draft's title, then its description, whose own `##` headings
 * (Problem, Solution, …) stay in it; it ends at the next of the work file's own sections.
 */
export function pullRequestOf(work: string): string {
  const lines = work.split(/\r?\n/);
  const heading = headingLines(lines);
  const at = lines.findIndex((l, i) => heading[i] && l.trim().toLowerCase() === "## pull request");

  if (at < 0) return "";

  const own = (l: string) => WORK_SECTIONS.includes(/^##\s+(.*)$/.exec(l)?.[1]?.trim().toLowerCase() ?? "");
  const end = lines.findIndex((l, i) => i > at && heading[i] && own(l));

  return lines
    .slice(at + 1, end < 0 ? undefined : end)
    .join("\n")
    .trim();
}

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
 * the criteria and their evidence, the judge's verdict, the review's rounds, the open decisions, what
 * was done and the pull request's draft. Refused while the verdict or a lens is missing or for another
 * commit, or without the summary or the draft. From outside the task's worktree, the report is read.
 */
export function reportTask(cwd: string, issue?: string, forge?: Forge): Result {
  const { id } = repoIdentity(cwd);
  const branch = git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out;
  const name = issue ?? (branch ? taskOfBranch(id, branch) : undefined);

  if (!name) throw new LthError(`no task has the branch ${branch || "(detached)"}`, "pass the issue: lth work report <issue>", 3);

  const dir = taskDir(id, name);
  const task = readState(dir);

  if (!task) throw new LthError(`no task for ${name}`, `start it with lth work start ${name}`, 3);

  // From the orchestrating session, the report as the task's session left it: read, not sealed again.
  if (issue !== undefined && task.worktree && !inside(cwd, task.worktree)) {
    const report = readReport(dir);

    if (!report) return act(`task ${name} has no report from its session yet`, `its session ends at built with lth work report ${name}`);

    // A report the branch moved past is said, as the commands that deliver from it refuse it.
    const head = existsSync(task.worktree) ? git(task.worktree, "rev-parse", "--verify", "--quiet", `refs/heads/${task.branch}`).out : "";
    const problem = reportProblem(dir, task, head);

    if (problem) return { ok: false, code: 3, error: problem.error, hint: problem.hint, data: { report, file: reportFile(dir) } };

    return done({ report, file: reportFile(dir) });
  }

  refuseHandedOver(task);

  if (branch !== task.branch)
    return act(`this checkout is on ${branch || "(detached)"}, not ${task.branch}`, "report from the task's own checkout");

  // Delivering: pushed once, then changed in its session (a rebase, a fix), as the judge and the review allow.
  if (!["built", "delivering"].includes(task.state))
    return act(`the task is ${task.state}: a task session reports at built`, `lth resume ${name} says how to get it built`);

  // The queued decisions it hands over enter lathe's record (#142): only the user's answer closes them.
  openQueued(dir);

  const head = git(cwd, "rev-parse", "HEAD").out;
  const verdict = readVerdict(dir);

  // The lenses of the change's tier first, then the judge (the build skill's order): a fix a lens asks for
  // would make the verdict stale.
  const tier = lensPlan(forge, cwd, task);
  const review = tier.lenses.map((lens) => ({ lens, sealed: readReview(dir, lens) }));
  const stale = review.find((r) => !r.sealed || r.sealed.head !== head);

  if (stale)
    return act(`the ${stale.lens} review has not looked at this commit`, `review it first: lth review ${name} --lens ${stale.lens}`);

  // As the pull request's gate: a flow walked since is one the ui review never read (C1-2).
  const unread = review.find((r) => flowsMoved(dir, r.sealed!));

  if (unread)
    return act(
      `a flow was walked since the ${unread.lens} review, which did not read its record`,
      `review it again: lth review ${name} --lens ${unread.lens}`,
    );

  if (!verdict)
    return act("the judge has not judged this commit", `once the lenses lth review ${name} names pass on it, judge it: lth judge ${name}`);

  // A verdict on an earlier commit holds when the change outside the tests is the same, with a green run here (#177).
  const held = verdict.head === head ? {} : carried(verdict, name, head, { checkout: cwd, base: task.base }, dir);

  if (held.problem) return act(held.problem, held.hint!);

  const work = existsSync(taskFiles(dir).work) ? readFileSync(taskFiles(dir).work, "utf8") : "";
  const summary = section(work, "Summary");
  const pullRequest = pullRequestOf(work);
  const missing = [!summary && "## Summary", !pullRequest && "## Pull request"].filter(Boolean);

  if (missing.length > 0)
    return act(
      `the work file has no ${missing.join(" or ")}: the orchestrating session delivers from them`,
      "write what was done in ## Summary and the pull request's draft (its title, then its description) in ## Pull request, then report again",
    );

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
    summary,
    pullRequest,
  };

  writeFileSync(reportFile(dir), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  appendEvent(dir, { event: "reported", head });

  return done({
    report: reportFile(dir),
    head,
    tier: { tier: tier.tier, why: tier.why, lenses: tier.lenses, estimate: ESTIMATE },
    next: "the orchestrating session delivers it",
  });
}
