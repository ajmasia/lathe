import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Tracker } from "./contract.ts";
import { git } from "./git.ts";
import { gitFacts } from "./gitfacts.ts";
import { repoIdentity } from "./identity.ts";
import { done, LthError, type Result } from "./output.ts";
import {
  appendEvent,
  branchFor,
  criteriaOf,
  moveTask,
  nextStep,
  readState,
  section,
  taskDir,
  taskFiles,
  workTemplate,
  writeState,
} from "./task.ts";

/** The status a started task's issue moves to. */
const IN_PROGRESS = "in-progress";

const hasRef = (cwd: string, ref: string) => git(cwd, "rev-parse", "--verify", "--quiet", ref).ok;

/** Switches to the task's branch, creating it from the base (its remote copy when there is one) the first time. */
function switchTo(cwd: string, branch: string, base: string): "created" | "switched" | "already" {
  if (git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out === branch) return "already";

  const dirty = git(cwd, "status", "--porcelain", "--untracked-files=no");

  if (dirty.out !== "")
    throw new LthError("the working tree has uncommitted changes", "commit or stash them, then run lth work start again");

  if (hasRef(cwd, `refs/heads/${branch}`)) {
    const r = git(cwd, "switch", "--quiet", branch);

    if (!r.ok)
      throw new LthError(`cannot switch to ${branch}: ${r.err.split("\n")[0]}`, "fix what git says, then run lth work start again");

    return "switched";
  }

  const from = hasRef(cwd, `refs/remotes/origin/${base}`) ? `origin/${base}` : base;
  const r = git(cwd, "switch", "--quiet", "--no-track", "-c", branch, from);

  if (!r.ok)
    throw new LthError(`cannot create ${branch} from ${from}: ${r.err.split("\n")[0]}`, "fix what git says, then run lth work start again");

  return "created";
}

/**
 * `lth work start <issue>`: the task's folder (work file, state, event log) outside the repo, its
 * branch from the base, and the issue moved to in progress. Starting a task again keeps what is there
 * and switches back to its branch.
 */
export function startTask(tracker: Tracker, issue: string, cwd: string): Result {
  const { id } = repoIdentity(cwd);
  const dir = taskDir(id, issue);
  const files = taskFiles(dir);
  const existing = readState(dir);

  if (existing) {
    const branch = switchTo(cwd, existing.branch, existing.base);

    appendEvent(dir, { event: "resumed-start", branch });

    return done({ task: existing, files, branch, created: false, next: nextStep(existing) });
  }

  const raw = tracker.fetchIssue(issue);
  const base = gitFacts(cwd).base;
  const now = new Date().toISOString();
  const state = {
    issue,
    title: raw.title,
    url: raw.url,
    branch: branchFor(issue, raw.title, raw.labels),
    base,
    state: "new" as const,
    updatedAt: now,
  };
  const branch = switchTo(cwd, state.branch, base);

  writeState(dir, state);

  if (!existsSync(files.work)) writeFileSync(files.work, workTemplate(state, criteriaOf(raw.body)), { mode: 0o600 });

  appendEvent(dir, { event: "started", branch: state.branch, base });

  let warning: string | undefined;

  try {
    tracker.setStatus(issue, IN_PROGRESS);
    appendEvent(dir, { event: "status", status: IN_PROGRESS });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);

    warning = `the task started, but the issue was not moved to ${IN_PROGRESS} (${why})`;
    appendEvent(dir, { event: "status-failed", status: IN_PROGRESS, error: why });
  }

  return done({ task: state, files, branch, created: true, next: nextStep(state), ...(warning ? { warning } : {}) });
}

/** `lth work move <issue> <state>`: the only way a task changes state. */
export function moveCommand(issue: string, to: string, cwd: string): Result {
  const task = moveTask(taskDir(repoIdentity(cwd).id, issue), to);

  return done({ task, next: nextStep(task) });
}

/** The task of the branch checked out, when no issue is given. */
function taskOfBranch(cwd: string): string {
  const branch = git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out;
  const m = /^[^/]+\/([A-Za-z0-9][A-Za-z0-9._-]*?)-/.exec(branch);

  if (!m) throw new LthError(`the branch ${branch || "(detached)"} names no task`, "pass the issue: lth resume <issue>");

  return m[1]!;
}

/** `lth resume [<issue>]`: the task's state, criteria, evidence and next step, from its files. */
export function resumeTask(issue: string | undefined, cwd: string): Result {
  const id = issue ?? taskOfBranch(cwd);
  const dir = taskDir(repoIdentity(cwd).id, id);
  const state = readState(dir);

  if (!state) throw new LthError(`no task for ${id}`, `start it with lth work start ${id}`, 3);

  const files = taskFiles(dir);
  const work = existsSync(files.work) ? readFileSync(files.work, "utf8") : "";
  const criteria = section(work, "Criteria")
    .split("\n")
    .filter((l) => /^\s*[-*]\s+\[[ xX]\]/.test(l));

  return done({
    task: state,
    files,
    criteria: criteria.map((l) => ({ text: l.replace(/^\s*[-*]\s+\[[ xX]\]\s+/, ""), met: /\[[xX]\]/.test(l) })),
    evidence: section(work, "Evidence"),
    next: section(work, "Next") || nextStep(state),
    step: nextStep(state),
  });
}
