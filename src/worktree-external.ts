/**
 * A task in a worktree another tool made (ADR 0036): lathe takes the checkout and its branch as they are, opens
 * nothing in it, and never removes it nor stops what runs there.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { isRecorded } from "./env-group.ts";
import { chomp, git, gitRaw } from "./git.ts";
import { gitFacts } from "./gitfacts.ts";
import { LthError } from "./output.ts";
import { appendEvent, taskOfBranch, type TaskState, writeState } from "./task.ts";

/** The worktree `lth work start --here` runs in, and its branch. */
export interface Here {
  path: string;
  branch: string;
}

/** The worktree `cwd` is in, for the task: a linked one, on a branch that is not the base nor another task's. */
export function hereOf(cwd: string, repoId: string, issue: string, existing: TaskState | undefined, holder: TaskState | undefined): Here {
  const path = chomp(gitRaw(cwd, "rev-parse", "--show-toplevel").out);
  const refuse = (error: string, hint: string) => new LthError(error, hint, 3);

  if (path === "") throw refuse("this is not a worktree", `run lth work start ${issue} --here inside the worktree the tool made`);

  const [own, common] = ["--git-dir", "--git-common-dir"].map((flag) => resolve(path, chomp(gitRaw(path, "rev-parse", flag).out)));

  // The orchestrating session's: taken for a task, nothing could be published from it any more (ADR 0017).
  if (own === common)
    throw refuse(
      "this is the repo's main checkout, not a worktree a tool made",
      `run it inside the tool's worktree; to work here, lth work start ${issue}`,
    );

  // Also a done task's: its lth work done would remove the worktree, or have the user remove it, under this one.
  if (holder) {
    const another = `make another worktree in the tool, then lth work start ${issue} --here in it`;
    const free = holder.state === "done" && holder.external ? `let go of it first with lth work done ${holder.issue}, or ` : "";

    throw refuse(`this worktree is task ${holder.issue}'s (${holder.state})`, `${free}${another}`);
  }

  const branch = git(path, "symbolic-ref", "--quiet", "--short", "HEAD").out;

  if (branch === "") throw refuse("this worktree is on a detached HEAD", "switch it to a branch for the task, then start it again");

  if (branch === gitFacts(path).base)
    throw refuse(`this worktree is on ${branch}, the base branch`, "switch it to a branch for the task, then start it again");

  if (existing) {
    if (existing.worktree && !existing.external && existsSync(existing.worktree))
      throw refuse(`lathe made the worktree of task ${issue}: ${existing.worktree}`, `open it with lth work open ${issue}`);

    if (existing.branch !== branch)
      throw refuse(`task ${issue} is on ${existing.branch}, and this worktree on ${branch}`, `switch this worktree to ${existing.branch}`);

    return { path, branch };
  }

  const other = taskOfBranch(repoId, branch);

  if (other !== undefined && other !== issue)
    throw refuse(`${branch} is the branch of task ${other}`, "switch this worktree to a branch of its own, then start it again");

  return { path, branch };
}

/** Records the worktree as the task's, made by another tool: nothing in it is touched, its setup is the tool's. */
export function takeHere(dir: string, task: TaskState, path: string, port: number | undefined): void {
  const next: TaskState = { ...task, worktree: path, external: true };

  delete next.port;
  writeState(dir, { ...next, ...(port ? { port } : {}) });
  appendEvent(dir, { event: "worktree", path, external: true, ...(port ? { port } : {}) });
}

/** What `lth work done` answers for an external task. */
export interface Left {
  removed: null;
  external: string;
  branch: "kept";
  next: string;
}

/** A done external task lets go of its worktree: nothing is removed or stopped, and what is left to do is said. */
export function leaveExternal(dir: string, task: TaskState, path: string): Left {
  const there = existsSync(path);
  const recorded = isRecorded(dir);
  const environment =
    there && recorded ? `take down the environment lth env up started there (lth env down ${task.issue}, run in it), then ` : "";
  const orphan = recorded
    ? `; the environment lth env up started there is still recorded as up: take it down with lth env down ${task.issue}, run in a checkout of ${task.branch}`
    : "";
  const rest: TaskState = { ...task };

  delete rest.worktree;
  writeState(dir, rest);
  appendEvent(dir, { event: "worktree-left", path, branch: "kept" });

  return {
    removed: null,
    external: path,
    branch: "kept",
    next: there
      ? `${environment}remove the worktree ${path} and end its session in the tool that made them: lathe stopped nothing there`
      : `the worktree ${path} is gone already: end its session in the tool, if it is still open${orphan}`,
  };
}
