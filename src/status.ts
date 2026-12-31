import { existsSync } from "node:fs";
import type { Forge, Tracker } from "./contract.ts";
import { ciState } from "./deliver-ci.ts";
import { taskDecisions } from "./decisions.ts";
import { eventsOf, lastOpened, waitingOf } from "./orchestrate-wait.ts";
import type { TaskState } from "./task.ts";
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
  /** When it was handed over from this machine, while it is not taken back (ADR 0047). */
  handedOver?: string;
  /** Whether another tool made its worktree and runs its session (ADR 0036). */
  external: boolean;
  /** How its session was opened in its worktree (subagent, background, tmux, print, external), or null when none was (ADR 0019, 0037). */
  launcher: string | null;
  /** The issues still open that block it, or null when they were not read (a done task, --local, a tracker that did not answer). */
  blockers: string[] | null;
}

/** The launcher of the task's session, from its event log. */
function launcherOf(dir: string, task: TaskState): string | null {
  const launcher = lastOpened(eventsOf(dir), task.external)?.launcher;

  return typeof launcher === "string" ? launcher : null;
}

/** Whether the task's work file holds a decision that blocks it (a queued one with its proposal does not). */
const blockingDecision = (dir: string): boolean => taskDecisions(dir).blocking.length > 0;

/** What the task's window session waits for: an answer at a permission prompt, or a look at a window that does nothing or is gone. */
const sessionWait = (dir: string, task: TaskState): string | undefined =>
  task.state === "done" ? undefined : waitingOf(dir, task).find((w) => ["permission", "quiet", "gone"].includes(w.reason))?.detail;

/** Why a task waits for the user: something only they can do next. */
function waits(dir: string, task: TaskState, ci: string | null): string | null {
  if (task.handedOver) return null;

  const session = sessionWait(dir, task);

  if (session) return session;

  if (blockingDecision(dir)) return "a blocking decision in its work file";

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
        external: task.external === true,
        pr,
        ci,
        waits: waits(dir, task, ci),
        ...(task.handedOver ? { handedOver: task.handedOver.at } : {}),
        launcher: task.state === "done" ? null : launcherOf(dir, task),
        blockers,
      };
    });

  return { tasks, warnings };
}
