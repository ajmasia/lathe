import { existsSync, readFileSync } from "node:fs";
import type { Forge, Tracker } from "./contract.ts";
import { ciState } from "./deliver.ts";
import { section, taskFiles, type TaskState } from "./task.ts";
import { listTasks } from "./worktree.ts";

export interface Row {
  issue: string;
  title: string;
  state: TaskState["state"];
  branch: string;
  worktree: string | null;
  pr: { number: string; url: string; state: string } | null;
  ci: string | null;
  /** Why the task waits for the user, or null when it does not. */
  waits: string | null;
  /** How its session was last opened (subagent, background, tmux), or null when it never was (ADR 0019). */
  launcher: string | null;
  /** The issues still open that block it, or null when they were not read (a done task, --local, a tracker that did not answer). */
  blockers: string[] | null;
}

/** The launcher of the task's last `lth work open`, from its event log. */
function launcherOf(dir: string): string | null {
  const file = taskFiles(dir).events;

  if (!existsSync(file)) return null;

  for (const line of readFileSync(file, "utf8").split("\n").reverse()) {
    try {
      const e = JSON.parse(line) as { event?: string; launcher?: unknown };

      if (e.event === "opened" && typeof e.launcher === "string") return e.launcher;
    } catch {
      continue;
    }
  }

  return null;
}

/** Whether the task's work file holds a decision that blocks it. */
function blockingDecision(dir: string): boolean {
  const file = taskFiles(dir).work;

  return existsSync(file) && /\[blocking\]/.test(section(readFileSync(file, "utf8"), "Decisions"));
}

/** Why a task waits for the user: something only they can do next. */
function waits(task: TaskState, ci: string | null, blocking: boolean): string | null {
  if (blocking) return "a blocking decision in its work file";

  if (task.state === "new") return "the agreement on the task";

  if (task.state === "blocked") return "what blocks it";

  if (task.state === "in_review" && ci === "green") return "the review and the merge";

  return null;
}

/**
 * `lth status`: every task of the repo at a glance (ADR 0007), with its worktree, pull request, CI and
 * whether it waits for the user, and the open issues that block it. With `local`, neither the forge nor
 * the tracker is asked: no pull request, CI or blockers.
 */
export function board(forge: Forge | undefined, repoId: string, trackerOf?: () => Tracker): { tasks: Row[]; warnings: string[] } {
  const warnings: string[] = [];
  let tracker: Tracker | undefined;

  // A repo whose tracker cannot be reached still has its board.
  try {
    tracker = trackerOf?.();
  } catch (e) {
    warnings.push(`the tracker could not be reached, so no blockers are shown (${e instanceof Error ? e.message : String(e)})`);
  }

  const tasks = listTasks(repoId)
    .sort((a, b) => a.task.issue.localeCompare(b.task.issue, undefined, { numeric: true }))
    .map(({ dir, task }): Row => {
      let pr: Row["pr"] = null;
      let ci: string | null = null;

      if (forge && task.state !== "new") {
        try {
          const found = forge.pullRequest(task.branch);

          if (found) {
            pr = { number: found.number, url: found.url, state: found.state };

            if (found.state === "open") ci = ciState(forge.checks(found.headSha), forge.requiredChecks(found.base) ?? []).state;
          }
        } catch (e) {
          warnings.push(`task ${task.issue}: the forge did not answer (${e instanceof Error ? e.message : String(e)})`);
        }
      }

      let blockers: string[] | null = null;

      if (tracker && task.state !== "done") {
        try {
          blockers = tracker
            .relations(task.issue)
            .blockers.filter((b) => b.state === "open")
            .map((b) => b.id);
        } catch (e) {
          warnings.push(`task ${task.issue}: its blockers could not be read (${e instanceof Error ? e.message : String(e)})`);
        }
      }

      return {
        issue: task.issue,
        title: task.title,
        state: task.state,
        branch: task.branch,
        worktree: task.worktree && existsSync(task.worktree) ? task.worktree : null,
        pr,
        ci,
        waits: waits(task, ci, blockingDecision(dir)),
        launcher: task.state === "done" ? null : launcherOf(dir),
        blockers,
      };
    });

  return { tasks, warnings };
}
