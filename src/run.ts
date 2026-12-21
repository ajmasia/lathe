import type { Tracker } from "./contract.ts";
import { done, LthError, type Result } from "./output.ts";
import { flatten } from "./others.ts";
import { criteriaOf, droppedTask, mergedTask, readState, type State, taskDir, taskOfBranch } from "./task.ts";

/**
 * A split feature's run (ADR 0020, way 2; #160): its parent's open children in dependency order, each
 * stacked only on the child that blocks it, and which one to start next. It only reads.
 */

interface Child {
  id: string;
  title: string;
  /** Its task's state, or null when it has none yet. */
  task: State | null;
  /** Its task's branch, when it has one. */
  branch: string | null;
  /** The child its branch goes on; null: from the base. */
  stacksOn: { issue: string; branch: string | null } | null;
  /** Other open blockers outside its stack: it waits until they are merged. */
  waitsFor?: string[];
  /** The blocked child that stops it, itself or one it depends on, and why. */
  stopped?: { by: string; why: string };
  /** Its task was given up with lth work drop: done, and nothing merged (#165). */
  dropped?: true;
  /** Written by someone other than the user: the spec is not its agreement, and it is grilled as any issue. */
  byOthers?: true;
}

/** A task already started and not yet handed to review: the one child the session is on. */
const IN_FLIGHT: State[] = ["new", "aligned", "building", "built", "delivering"];

/** Far enough for another child to stack on: its pull request is open, or it is merged. */
const STACKABLE: State[] = ["in_review", "done"];

/** The children in dependency order, smallest number first among those ready; a cycle is refused. */
function ordered(ids: string[], blockersOf: Map<string, string[]>): string[] {
  const left = new Set(ids);
  const out: string[] = [];

  while (left.size > 0) {
    const ready = [...left]
      .filter((id) => blockersOf.get(id)!.every((b) => !left.has(b)))
      .sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));

    if (ready.length === 0) {
      // Only the children on a cycle: those that reach themselves through their blockers.
      const reaches = (from: string, to: string) => {
        const seen = new Set<string>();
        const todo = [...blockersOf.get(from)!];

        while (todo.length > 0) {
          const at = todo.pop()!;

          if (at === to) return true;

          if (seen.has(at) || !left.has(at)) continue;

          seen.add(at);
          todo.push(...blockersOf.get(at)!);
        }

        return false;
      };

      const on = [...left].filter((id) => reaches(id, id));

      const cycle = [...on].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b)).map((id) => `#${id}`);

      throw new LthError(
        `the children block each other in a cycle: ${cycle.join(", ")}`,
        "take away one of their blockers with lth issue block <child> --remove <n>",
        3,
      );
    }

    out.push(ready[0]!);
    left.delete(ready[0]!);
  }

  return out;
}

/** `lth run <parent> [--next]`: the plan of a split feature's children, and with `next` the one to start. */
export function runPlan(tracker: Tracker, repoId: string, parent: string, base: string, next: boolean): Result {
  const kids = tracker.relations(parent).children;

  if (kids.length === 0) throw new LthError(`issue ${parent} has no children`, "split it first, with the lth-split skill", 3);

  const issues = new Map(kids.map((id) => [id, tracker.fetchIssue(id)]));
  const tasks = new Map(kids.map((id) => [id, readState(taskDir(repoId, id))]));
  // Merged: its issue is closed, or lth work close saw its pull request merged (onto a stacked branch, the issue may stay open).
  const isMerged = (id: string) => mergedTask(taskDir(repoId, id));
  const open = kids.filter((id) => issues.get(id)!.state === "open" && !isMerged(id));
  const merged = kids.filter((id) => !open.includes(id));
  const viewer = tracker.viewer();
  const vague = open.filter((id) => criteriaOf(issues.get(id)!.body).length === 0);

  if (vague.length > 0)
    throw new LthError(
      `${vague.map((id) => `#${id}`).join(", ")} ${vague.length === 1 ? "has" : "have"} no criteria`,
      "give each open child a ## Criteria section of checkable lines, then run it again",
      3,
    );

  const blockers = new Map(open.map((id) => [id, tracker.relations(id).blockers]));
  // Open siblings only: a closed child is merged, and blocks nothing any more.
  const siblingsOf = new Map(
    open.map((id) => [
      id,
      blockers
        .get(id)!
        .filter((b) => open.includes(b.id))
        .map((b) => b.id),
    ]),
  );
  const outside = new Map(
    open.map((id) => [
      id,
      blockers
        .get(id)!
        .filter((b) => !kids.includes(b.id) && b.state === "open" && !isMerged(b.id))
        .map((b) => b.id),
    ]),
  );
  const order = ordered(open, siblingsOf);
  const plan = new Map<string, Child>();

  for (const id of order) {
    const task = tasks.get(id);
    const on = siblingsOf.get(id)!.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const below = on.at(-1);
    // A started child stacks where its task really is: the task of its base branch, or the base.
    const real = task ? taskOfBranch(repoId, task.base) : undefined;
    const byOthers = issues.get(id)!.author !== viewer;
    const child: Child = {
      id,
      // A title by someone else never reaches the session: it is grilled as any issue (lth issue <id>).
      title: byOthers ? `An issue by ${flatten(issues.get(id)!.author, 60)}` : issues.get(id)!.title,
      task: task?.state ?? null,
      branch: task?.branch ?? null,
      stacksOn: task
        ? real === undefined
          ? null
          : { issue: real, branch: task.base }
        : below === undefined
          ? null
          : { issue: below, branch: plan.get(below)!.branch },
    };

    if (byOthers) child.byOthers = true;

    // The stack under it: what it goes on, and what that goes on, down to the base, as each really stands.
    const stack = new Set<string>();

    for (let at = child.stacksOn?.issue; at !== undefined && !stack.has(at);) {
      stack.add(at);
      at = plan.get(at)?.stacksOn?.issue ?? (tasks.get(at) ? taskOfBranch(repoId, tasks.get(at)!.base) : undefined);
    }

    const waits = on.filter((b) => !stack.has(b));

    if (waits.length > 0) child.waitsFor = waits;

    if (task?.state === "blocked") child.stopped = { by: id, why: "its task is blocked" };
    else if (droppedTask(taskDir(repoId, id))) {
      child.dropped = true;
      child.stopped = { by: id, why: "its task was dropped: nothing to stack on" };
    } else if (outside.get(id)!.length > 0)
      child.stopped = {
        by: id,
        why: `blocked by ${outside
          .get(id)!
          .map((b) => `#${b}`)
          .join(", ")}, outside the split`,
      };
    else {
      const stopper = on.map((b) => plan.get(b)!.stopped).find((s) => s !== undefined);

      if (stopper) child.stopped = stopper;
    }

    plan.set(id, child);
  }

  const children = order.map((id) => plan.get(id)!);
  // A dropped child whose issue the user closed is closed by their word, not merged: it is named (#165).
  const dropped = merged.filter((id) => droppedTask(taskDir(repoId, id)));
  const answer = { parent, base, children, merged, ...(dropped.length > 0 ? { dropped } : {}) };

  return done(next ? { ...answer, ...nextOf(parent, children, siblingsOf, dropped) } : answer);
}

/** The next child to start, or why the run stops. */
function nextOf(parent: string, children: Child[], siblingsOf: Map<string, string[]>, dropped: string[]) {
  if (children.length === 0)
    return {
      next: null,
      stop: {
        reason: "done",
        detail:
          dropped.length === 0
            ? `every child is merged: close the parent with lth work close ${parent}`
            : `every child is merged or closed by the user (${dropped.map((d) => `#${d}`).join(", ")} dropped, not merged: say so in the summary): close the parent with lth work close ${parent}`,
      },
    };

  const busy = children.find((c) => c.task !== null && IN_FLIGHT.includes(c.task));

  if (busy) return { next: null, stop: { reason: "in-flight", issue: busy.id, detail: `finish #${busy.id} first: one child at a time` } };

  const byId = new Map(children.map((c) => [c.id, c]));
  const fresh = children.filter((c) => c.task === null);

  const ready = fresh.find(
    (c) =>
      c.stopped === undefined &&
      c.waitsFor === undefined &&
      siblingsOf.get(c.id)!.every((b) => STACKABLE.includes(byId.get(b)!.task as State)),
  );

  if (ready) {
    const after = ready.stacksOn?.issue ?? null;

    return {
      next: {
        issue: ready.id,
        after,
        command: `lth work start ${ready.id}${after === null ? "" : ` --after ${after}`}`,
        ...(ready.byOthers ? { byOthers: true } : {}),
      },
    };
  }

  // Stopped: a child that still needs the user (its own task blocked, or not started), not one already in review.
  const stopped = children
    .filter((c) => c.stopped !== undefined && (c.task === null || c.task === "blocked" || c.dropped))
    .map((c) => c.id);
  const waiting = fresh.filter((c) => c.stopped === undefined).map((c) => c.id);

  const droppedOpen = children.filter((c) => c.dropped).map((c) => c.id);

  if (stopped.length > 0)
    return {
      next: null,
      stop: {
        reason: "stopped",
        issues: stopped,
        ...(waiting.length > 0 ? { waiting } : {}),
        // Every child that stops the run by itself, and why: the user sees all of them at once.
        detail: [
          // The root of each stop, even one already in review that stops the children on it.
          ...[...new Set(children.filter((c) => stopped.includes(c.id)).map((c) => c.stopped!.by))]
            .map((root) => children.find((c) => c.id === root)!)
            .filter((c) => !c.dropped)
            .map((c) => `#${c.id}: ${c.stopped!.why}, solve what blocks it`),
          ...(droppedOpen.length === 0
            ? []
            : [
                `${droppedOpen.map((d) => `#${d}`).join(", ")} dropped: close its issue (the user's word, it then counts as done) or take it out of the split (lth issue parent <child> --remove ${parent})`,
              ]),
        ].join("; "),
      },
    };

  if (waiting.length > 0)
    return {
      next: null,
      stop: { reason: "waiting", issues: waiting, detail: "every child left waits for a blocker to be merged or reach review" },
    };

  return { next: null, stop: { reason: "none-left", detail: "every open child is started: wait for their pull requests to be merged" } };
}
