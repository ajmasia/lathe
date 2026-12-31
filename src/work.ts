import { heldOf } from "./compact-hold.ts";
import { openQueued, queuedRefusal } from "./decisions.ts";
import { recordOutcomes } from "./metrics-outcomes.ts";
import { createHash } from "node:crypto";
import { alignedGate } from "./judge.ts";
import { type Lens, readReview } from "./review.ts";
import { parked, parkedOn, type Way, waysHint, waysOf } from "./review-rounds.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setting } from "./shared.ts";
import type { Tracker } from "./contract.ts";
import { git, mainWorktree, ownCommits } from "./git.ts";
import { gitFacts } from "./gitfacts.ts";
import { repoIdentity } from "./identity.ts";
import { areasOf } from "./labels.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { quoted } from "./publish.ts";
import {
  type State,
  type TaskState,
  appendEvent,
  branchFor,
  criteriaOf,
  withCriteria,
  moveTask,
  nextStep,
  readState,
  refuseHandedOver,
  ELSEWHERE,
  section,
  taskDir,
  taskFiles,
  taskOfBranch,
  tasksOn,
  toDone,
  mergedTask,
  workTemplate,
  writeState,
} from "./task.ts";
import { hereOf, takeHere } from "./worktree-external.ts";
import { addWorktree, checkLimit, holderOf, overlaps, pickPort, removeWorktree } from "./worktree.ts";
import { prepare } from "./worktree-setup.ts";
import { vaultProblem, wikiIndex } from "./vault.ts";
import { noteLeft } from "./vault-repo.ts";
import { publishedLanguage } from "./language.ts";
import { markRead, unread } from "./orchestrate-send.ts";
import { testChangedOf } from "./testrun.ts";
import { taskSessionOf } from "./sessions.ts";
import { publications } from "./publications.ts";
import { sensitiveOf } from "./risk.ts";
import { uiChange, uiPaths } from "./ui.ts";

/** The states in which the issue may still be moved to in progress. */
const EARLY: State[] = ["new", "aligned", "building"];

/** The status a started task's issue moves to. */
const IN_PROGRESS = "in-progress";

const hasRef = (cwd: string, ref: string) => git(cwd, "rev-parse", "--verify", "--quiet", ref).ok;

/** Switches to the task's branch, creating it from the base (its remote copy when there is one) the first time; `again` is what to run after a refusal. */
export function switchTo(
  cwd: string,
  branch: string,
  base: string,
  again = "run lth work start again",
): "created" | "switched" | "already" {
  if (git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out === branch) return "already";

  const dirty = git(cwd, "status", "--porcelain", "--untracked-files=no");

  if (dirty.out !== "") throw new LthError("the working tree has uncommitted changes", `commit or stash them, then ${again}`);

  if (hasRef(cwd, `refs/heads/${branch}`)) {
    const r = git(cwd, "switch", "--quiet", branch);

    if (!r.ok) throw new LthError(`cannot switch to ${branch}: ${r.err.split("\n")[0]}`, `fix what git says, then ${again}`);

    return "switched";
  }

  const from = fromRef(cwd, base);
  const r = git(cwd, "switch", "--quiet", "--no-track", "-c", branch, from);

  if (!r.ok) throw new LthError(`cannot create ${branch} from ${from}: ${r.err.split("\n")[0]}`, `fix what git says, then ${again}`);

  return "created";
}

/** Where a new branch starts: the remote's copy of the base when it holds commits the local one lacks; a local parent branch may be ahead. */
function fromRef(cwd: string, base: string): string {
  const remote = `refs/remotes/origin/${base}`;
  const useRemote = hasRef(cwd, remote) && (!hasRef(cwd, `refs/heads/${base}`) || git(cwd, "merge-base", "--is-ancestor", base, remote).ok);

  return useRemote ? `origin/${base}` : base;
}

/**
 * `lth work start <issue>`: the task's folder (work file, state, event log) outside the repo, its
 * branch from the base, and the issue moved to in progress. Starting a task again keeps what is there
 * and switches back to its branch.
 */
/**
 * The issue's open blockers, each with the branch of its task when one is under way; blockers that
 * cannot be read stop nothing, and are said.
 */
function openBlockers(
  tracker: Tracker,
  repoId: string,
  issue: string,
  after: string | undefined,
): { blockers: { id: string; branch: string | null }[]; warning?: string } {
  try {
    // Stacked on `after`, the task holds its whole stack: `after`, what it goes on, down to the base.
    const stack = new Set<string>();

    for (let at = after; at !== undefined && !stack.has(at);) {
      stack.add(at);

      const base = readState(taskDir(repoId, at))?.base;

      at = base === undefined ? undefined : taskOfBranch(repoId, base);
    }

    // A blocker whose task is merged (done through lth work close) is merged, though its issue may stay open.
    const blockers = tracker
      .relations(issue)
      .blockers.filter((b) => b.state === "open" && !stack.has(b.id))
      .map((b) => ({ id: b.id, task: readState(taskDir(repoId, b.id)) }))
      .filter((b) => !mergedTask(taskDir(repoId, b.id)))
      .map((b) => ({ id: b.id, branch: b.task ? b.task.branch : null }));

    return { blockers };
  } catch (e) {
    return {
      blockers: [],
      warning: `its blockers could not be read (${e instanceof Error ? e.message : String(e)}): started without checking them`,
    };
  }
}

/**
 * Whether the task is a split parent: its issue has children in the tracker, and its branch holds no
 * commit of its own (a parent is never built). One that cannot be read is not taken for a parent.
 */
function isParent(tracker: Tracker, cwd: string, repoId: string, issue: string): boolean {
  const task = readState(taskDir(repoId, issue));

  if (!task || ownCommits(cwd, task.branch, task.base) !== 0) return false;

  try {
    return tracker.relations(issue).children.length > 0;
  } catch {
    return false;
  }
}

export function startTask(
  tracker: Tracker,
  issue: string,
  cwd: string,
  after?: string,
  inWorktree = false,
  apart = false,
  inHere = false,
): Result {
  const { id } = repoIdentity(cwd);
  const dir = taskDir(id, issue);
  const files = taskFiles(dir);
  const existing = readState(dir);

  if (existing) {
    // A done task is not reopened: no branch to switch to, no worktree to build again.
    if (existing.state === "done") return act(`task ${issue} is done`, "start another issue, or look at it with lth resume " + issue);

    refuseHandedOver(existing);

    const here = inHere ? hereOf(cwd, id, issue, existing, holderOf(id, issue, cwd)) : undefined;
    const wantsWorktree = inWorktree || existing.worktree !== undefined;
    const has = existing.worktree !== undefined && existsSync(existing.worktree);

    // The tool's worktree is gone: one of lathe's takes its place only when asked for.
    if (existing.external && !has && !here && !inWorktree)
      return act(
        `the worktree of task ${issue} is gone (${existing.worktree}): another tool made it`,
        `start it in the tool's new worktree with lth work start ${issue} --here, or in one of lathe's with --worktree`,
      );

    if ((wantsWorktree || here) && !has) checkLimit(id);

    // A port the task holds already, given by lth env up, stays its own: its app may run on it.
    if (here && here.path !== existing.worktree) takeHere(dir, existing, here.path, existing.port ?? pickPort(id));

    const prepared = wantsWorktree && !here ? worktreeFor(cwd, id, dir, existing) : undefined;
    const branch = wantsWorktree || here ? "worktree" : switchTo(cwd, existing.branch, existing.base);

    appendEvent(dir, { event: "resumed-start", branch });

    // A work file lost to a start that failed half way is written again, from the issue.
    if (!existsSync(files.work))
      writeFileSync(files.work, workTemplate(existing, criteriaOf(tracker.fetchIssue(issue).body)), { mode: 0o600 });

    // A move to in progress that failed the first time is tried again, only while the task has not
    // gone further: a later status (in review, closed) must not be moved back.
    const retry = existing.issueStatus !== IN_PROGRESS && EARLY.includes(existing.state);
    const warnings = [retry ? moveIssue(tracker, dir, readState(dir)!) : undefined, prepared?.warning].filter(Boolean);
    const task = readState(dir)!;

    return done({
      task,
      files,
      branch,
      created: false,
      next: nextStep(task),
      ...(prepared ? { setup: prepared.setup } : {}),
      ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
    });
  }

  const here = inHere ? hereOf(cwd, id, issue, undefined, holderOf(id, issue, cwd)) : undefined;
  /** The start's own way, for the commands its refusals name. */
  const how = here ? " --here" : inWorktree ? " --worktree" : "";

  if (inWorktree || here) checkLimit(id);

  // Before the task exists: a shared setup not accepted yet leaves nothing half made.
  if (inWorktree && !here) setting(cwd, "worktree.setup");

  const raw = tracker.fetchIssue(issue);

  // One task, one folder: a task started by another of its ids (a ClickUp task's own id, when it has a
  // custom one) would be a second task on the same branch.
  if (raw.id !== issue) {
    return act(`${issue} is ${raw.id} on ${tracker.name}`, `start it by that id: lth work start ${raw.id}`, { id: raw.id });
  }

  const base = after === undefined ? gitFacts(cwd).base : parentBranch(id, after);
  const now = new Date().toISOString();
  const state = {
    issue,
    title: raw.title,
    url: raw.url,
    ticket: raw.id,
    branch: here?.branch ?? branchName(cwd, raw.id, raw.title, raw.labels),
    base,
    state: "new" as const,
    updatedAt: now,
    areas: areasOf(raw.labels),
    tier2: sensitiveOf(cwd),
    uiPaths: uiPaths(cwd),
  };
  // Asked before anything is made: once the task exists, stacking it is no longer a start option.
  // A split parent is never built, its children are: its task shares no code with a start (#165).
  const near = after === undefined && !apart ? overlaps(id, issue, state.areas).filter((other) => !isParent(tracker, cwd, id, other)) : [];

  if (near.length > 0) {
    return act(
      `open tasks share an area with this one (${near.join(", ")}): they may touch the same code`,
      `stack it on one: lth work start ${issue} --after <issue>; or start it apart: lth work start ${issue} --apart${how}`,
      { near },
    );
  }

  // Stacked on one, that one blocks it no longer; the others still do.
  const found = openBlockers(tracker, id, issue, after);
  // Started apart, as asked: its open blockers are said, never a stop, whichever stop it was asked for.
  const blocking = apart
    ? {
        blockers: [],
        warning:
          found.warning ??
          (found.blockers.length > 0
            ? `started apart while open issues block it (${found.blockers.map((b) => b.id).join(", ")})`
            : undefined),
      }
    : found;

  if (blocking.blockers.length > 0) {
    // Already stacked on one, it cannot be stacked on another too: the others are finished first.
    const ways = blocking.blockers.map((b) =>
      b.branch === null || after !== undefined
        ? `finish ${b.id} first`
        : `stack it on ${b.id}: lth work start ${issue} --after ${b.id}${how}`,
    );

    return act(
      `open issues block this one (${blocking.blockers.map((b) => b.id).join(", ")})`,
      `${ways.join("; ")}; or start it apart: lth work start ${issue}${after === undefined ? "" : ` --after ${after}`} --apart${how}`,
      { blockers: blocking.blockers },
    );
  }

  const branch = inWorktree || here ? "worktree" : switchTo(cwd, state.branch, base);

  writeState(dir, state);

  if (!existsSync(files.work)) writeFileSync(files.work, workTemplate(state, criteriaOf(raw.body)), { mode: 0o600 });

  appendEvent(dir, { event: "started", branch: state.branch, base });

  if (here) takeHere(dir, state, here.path, pickPort(id));

  const prepared = inWorktree && !here ? worktreeFor(cwd, id, dir, state) : undefined;

  // Lathe cuts its own worktree's branch from the parent's; a tool cut this one, from the base more often than not.
  const from = fromRef(cwd, base);
  const apartFromParent =
    here && after !== undefined && !git(here.path, "merge-base", "--is-ancestor", from, "HEAD").ok
      ? `${here.branch} does not hold the commits of ${from}, the branch of task ${after} it stacks on: merge or rebase onto it before building`
      : undefined;

  const warnings = [blocking.warning, apartFromParent, moveIssue(tracker, dir, readState(dir)!), prepared?.warning].filter(Boolean);
  const task = readState(dir)!;

  return done({
    task,
    files,
    branch,
    created: true,
    next: nextStep(task),
    ...(prepared ? { setup: prepared.setup } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
  });
}

/** The task's branch by the repo's pattern (`git.branch`), refused when git would not take it as a name. */
function branchName(cwd: string, ticket: string, title: string, labels: string[]): string {
  const pattern = setting(cwd, "git.branch");
  const name = branchFor(ticket, title, labels, typeof pattern === "string" && pattern !== "" ? pattern : undefined);

  if (!git(cwd, "check-ref-format", "--branch", name).ok) {
    throw new LthError(`${JSON.stringify(name)} is not a branch name git takes`, 'fix the pattern: lth config set git.branch "<pattern>"');
  }

  return name;
}

/** The task's worktree, created and prepared the first time; answers what its setup came to, when one ran. */
export function worktreeFor(cwd: string, repoId: string, dir: string, task: TaskState): ReturnType<typeof prepare> {
  if (task.worktree && existsSync(task.worktree)) return undefined;

  // A shared setup not accepted yet stops here, before there is a worktree with nothing installed.
  setting(cwd, "worktree.setup");

  const port = task.port ?? pickPort(repoId);
  const path = addWorktree(cwd, repoId, task.branch, fromRef(cwd, task.base));

  const next: TaskState = { ...readState(dir)!, worktree: path, ...(port ? { port } : {}) };

  // Lathe's own from here, whoever made the one before.
  delete next.external;
  writeState(dir, next);
  appendEvent(dir, { event: "worktree", path, ...(port ? { port } : {}) });

  return prepare(cwd, dir, path, port);
}

/** A stacked task's base: the branch of the task it goes on, which must exist. */
function parentBranch(repoId: string, after: string): string {
  const parent = readState(taskDir(repoId, after));

  if (!parent) throw new LthError(`no task for ${after} to stack on`, `start it first: lth work start ${after}`, 3);

  return parent.branch;
}

/** Moves the issue to in progress and records it; a failure is a warning, and starting again retries it. */
export function moveIssue(tracker: Tracker, dir: string, state: TaskState): string | undefined {
  // A tracker that says it is read-only is never written to, and there is nothing to retry.
  if (tracker.readOnly) {
    appendEvent(dir, { event: "status-skipped", status: IN_PROGRESS, reason: "read-only tracker" });

    return `the task started; ${tracker.name} is read-only, so move the issue to ${IN_PROGRESS} by hand`;
  }

  try {
    tracker.setStatus(state.issue, IN_PROGRESS);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);

    appendEvent(dir, { event: "status-failed", status: IN_PROGRESS, error: why });

    return `the task started, but the issue was not moved to ${IN_PROGRESS} (${why}); run lth work start ${state.issue} again to retry`;
  }

  writeState(dir, { ...state, issueStatus: IN_PROGRESS });
  appendEvent(dir, { event: "status", status: IN_PROGRESS });

  return undefined;
}

/** `lth work move <issue> <state>`: the only way a task changes state. */
export function moveCommand(issue: string, to: string, cwd: string, tracker: () => Tracker, approve?: string, way?: string): Result {
  const repo = repoIdentity(cwd).id;
  const dir = taskDir(repo, issue);
  const current = readState(dir);

  if (way !== undefined) return wayOn(dir, repo, issue, to, way, approve);

  if (approve !== undefined) return approveUnblock(dir, repo, issue, to, approve);

  // A task the review parked moves on only by the way the user chose (ADR 0025).
  if (current?.state === "blocked" && to !== "blocked" && parked(dir)) {
    return act(`the review parked the task: it moves on only by the way the user chooses`, waysHint(dir, issue, current.before));
  }

  // Every move records the queued decisions lathe has not seen yet; a move to done needs them answered.
  const queued = to === "done" ? queuedRefusal(dir, issue) : (openQueued(dir), undefined);

  if (queued) return queued;

  // ADR 0012: a task is aligned only once its criteria can be checked. A blocked task going back is not a new alignment.
  const aligned = to === "aligned" && current?.state === "new" ? alignedGate(dir, issue, tracker()) : undefined;

  const task = moveTask(dir, to);

  // The work file takes the criteria as last agreed (#113): nothing is built or checked off yet.
  if (aligned) {
    const { work } = taskFiles(dir);

    if (existsSync(work))
      writeFileSync(
        work,
        withCriteria(
          readFileSync(work, "utf8"),
          aligned.criteria.map((c) => `- [ ] ${c}`),
        ),
        { mode: 0o600 },
      );
  }

  if (current?.state !== "blocked" || !hasRounds(task))
    return done({ task, next: nextStep(task), ...(to === "built" ? noteLeft(cwd, issue) : {}) });

  // Out of blocked with rounds counted: moved, but the count starts again only with the user's approval (#43).
  const preview = unblockPreview(dir, repo, issue, task);

  // A preview raised in the task's session waits for the user: lth status --wait says so until it is approved.
  appendEvent(dir, { event: "preview", what: `unblock to ${to}`, hash: preview.hash });

  return act(
    "moved, but the judge's round count was kept: show the user what blocked it and this move; the count starts again only with their approval",
    `after the user's OK: lth work move ${issue} ${to} --approve ${preview.hash}`,
    preview,
  );
}

/** Only the judge's count is started again by an unblock: the review's never is (ADR 0025). */
const hasRounds = (task: TaskState) => task.judgeRounds !== undefined;

type TaskEvent = { at: string; event: string; [key: string]: unknown };

/** The task's event log, oldest first. */
function eventsOf(dir: string): TaskEvent[] {
  const file = taskFiles(dir).events;

  if (!existsSync(file)) return [];

  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as TaskEvent);
}

/** The last move in the task's event log, if any. */
const lastMove = (dir: string) =>
  eventsOf(dir).findLast((e) => e.event === "moved") as (TaskEvent & { from: string; to: string }) | undefined;

/** The rounds that block a task: a verdict, a review, or a run that changed the checkout. */
const BLOCKING = ["judged", "judge-wrote", "reviewed", "review-wrote"];

/** What blocked the task: the last judge or review round before it was moved to blocked, with the review's findings by title. */
function foundOf(dir: string): Record<string, unknown> | undefined {
  const events = eventsOf(dir);
  const blockedAt = events.findLastIndex((e) => e.event === "moved" && e.to === "blocked");
  const round = events.slice(0, Math.max(blockedAt, 0)).findLast((e) => BLOCKING.includes(e.event));

  if (!round) return undefined;

  const found: Record<string, unknown> = { ...round };

  delete found.at;

  if (round.event !== "reviewed") return found;

  const ids = (round.technical as string[] | undefined) ?? [];
  const sealed = readReview(dir, round.lens as Lens);

  return { ...found, findings: (sealed?.findings ?? []).filter((f) => ids.includes(f.id)).map((f) => `${f.id} ${f.title}`) };
}

/** What the user approves when they unblock a task: this unblock (its time), its move, what blocked it and the counts it would start again. */
function unblockPreview(dir: string, repo: string, issue: string, task: TaskState) {
  const unblock = lastMove(dir);
  const found = foundOf(dir);
  const judge = { rounds: task.judgeRounds ?? 0 };
  const review = { round: task.reviewRound?.n ?? 0 };
  const move = { from: "blocked", to: task.state };
  const hash = createHash("sha256")
    .update(JSON.stringify({ repo, issue, at: unblock?.at, move, judge: judge.rounds, review: review.round }), "utf8")
    .digest("hex");

  return { task, move, ...(found ? { found } : {}), judge, review, hash };
}

/** `lth work move <issue> <state> --approve <hash>`: the user's approval of the unblock just made, which starts the counts again. */
function approveUnblock(dir: string, repo: string, issue: string, to: string, approve: string): Result {
  const task = readState(dir);

  if (!task) throw new LthError("no such task", "start it with lth work start <issue>");

  const unblock = lastMove(dir);

  if (task.state !== to || unblock?.from !== "blocked" || unblock.to !== to || !hasRounds(task)) {
    return act(
      `nothing to approve: the task's last move is not an unblock to ${to} with rounds counted`,
      `unblock it first, without --approve: lth work move ${issue} <state>`,
    );
  }

  const preview = unblockPreview(dir, repo, issue, task);

  if (approve !== preview.hash) {
    return act(
      "the approved hash is not this unblock's: the task moved or was judged or reviewed since its preview",
      `preview it again: block and unblock it with the user, then approve the new hash`,
      preview,
    );
  }

  const next: TaskState = { ...task, updatedAt: new Date().toISOString() };

  delete next.judgeRounds;
  writeState(dir, next);
  appendEvent(dir, { event: "rounds-reset", to, hash: approve });

  return done({ task: next, next: nextStep(next) });
}

/**
 * `lth work move <issue> <state> --way deliver|fix`: the user's way on for a parked task, previewed, then with
 * their approved hash taken. Deliver goes back to built with the blockers as notes; fix goes back to building
 * for one focused round, once.
 */
function wayOn(dir: string, repo: string, issue: string, to: string, way: string, approve?: string): Result {
  const task = readState(dir);

  if (!task) throw new LthError("no such task", "start it with lth work start <issue>");

  if (task.state !== "blocked" || !parked(dir))
    return act("the task is not parked by the review: there is no way to choose", `lth resume ${issue}`);

  // Deliver goes back to where the task was blocked from; fix, through it, to building.
  const wants: Record<string, string> = { deliver: task.before ?? "built", fix: "building" };

  if (!(way in wants)) return act(`no way "${way}": deliver or fix`, waysHint(dir, issue, task.before));

  if (to !== wants[way])
    return act(`the way ${way} moves the task to ${wants[way]}, not ${to}`, `lth work move ${issue} ${wants[way]} --way ${way}`);

  if (way === "fix" && waysOf(dir).includes("fix"))
    return act("the user allowed one focused fix already", waysHint(dir, issue, task.before));

  const blocked = lastMove(dir);
  const open = parkedOn(dir);
  const hash = createHash("sha256")
    .update(JSON.stringify({ repo, issue, way, to, at: blocked?.at, open }), "utf8")
    .digest("hex");
  const preview = { way, move: { from: "blocked", to }, open, hash };

  if (approve === undefined) {
    appendEvent(dir, { event: "preview", what: `parked: ${way}`, hash });

    return act(
      `preview: show the user the way on (${way}) and what is still open, and move it only after their OK`,
      `after the user's OK: lth work move ${issue} ${to} --way ${way} --approve <hash>`,
      preview,
    );
  }

  if (approve !== hash)
    return act(
      "the approved way is not this preview's: the task moved since",
      `preview it again: lth work move ${issue} ${to} --way ${way}`,
      preview,
    );

  const back = moveTask(dir, task.before ?? "built");
  const moved = back.state === to ? back : moveTask(dir, to);

  appendEvent(dir, { event: "way", way: way as Way, hash, round: task.reviewRound?.n ?? 0 });

  return done({ task: moved, way, next: nextStep(moved) });
}

/** The task of the branch checked out, when no issue is given: the one whose state names that branch. */
function currentTask(cwd: string, repoId: string): string {
  const branch = git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out;
  const found = branch ? taskOfBranch(repoId, branch) : undefined;

  if (!found) throw new LthError(`no task has the branch ${branch || "(detached)"}`, "pass the issue: lth resume <issue>", 3);

  return found;
}

/** `lth resume [<issue>]`: the task's state, criteria, evidence and next step, from its files. */
export function resumeTask(issue: string | undefined, cwd: string, options: { markRead?: boolean } = {}): Result {
  const repoId = repoIdentity(cwd).id;
  const id = issue ?? currentTask(cwd, repoId);
  const dir = taskDir(repoId, id);
  const state = readState(dir);

  if (!state) throw new LthError(`no task for ${id}`, `start it with lth work start ${id}`, 3);

  const files = taskFiles(dir);
  const wiki = wikiIndex(cwd);
  const vaultUnusable = vaultProblem(cwd);
  const inbox = unread(dir);
  const pending = publications(dir)
    .filter((p) => p.status === "pending")
    .map((p) => ({ n: p.n, kind: p.kind }));

  // Read in the task's own session (one opened again to read it), it is read: lth work wait does not give it again.
  if (inbox.length > 0 && options.markRead !== false && taskSessionOf(cwd) === id) markRead(dir, inbox.at(-1)!.n);

  const held = heldOf(dir);
  const changed = testChangedOf(cwd, state.base);
  const work = existsSync(files.work) ? readFileSync(files.work, "utf8") : "";
  const criteria = section(work, "Criteria")
    .split("\n")
    .filter((l) => /^\s*[-*]\s+\[[ xX]\]/.test(l));

  return done({
    task: state,
    files,
    criteria: criteria.map((l) => ({ text: l.replace(/^\s*[-*]\s+\[[ xX]\]\s+/, ""), met: /\[[xX]\]/.test(l) })),
    evidence: section(work, "Evidence"),
    // What a handover brought: its author's claims, never this machine's evidence (ADR 0047).
    ...(section(work, ELSEWHERE) ? { evidenceElsewhere: section(work, ELSEWHERE) } : {}),
    next: (!state.handedOver && section(work, "Next")) || nextStep(state),
    step: nextStep(state),
    // The command for the tests the change touches, for the build skill to run while working; or why there is none to run.
    ...(changed.command ? { testChanged: changed.command } : {}),
    ...(changed.problem ? { testChangedUnusable: changed.problem } : {}),
    // Whether what is committed touches the interface (ADR 0034), or why that cannot be told; a task done has nothing left to show.
    ...(state.state === "done" ? {} : uiChange(cwd, state)),
    // The project wiki's index, for the build and grill skills to read before working.
    ...(wiki ? { wiki } : {}),
    // A vault setting lathe cannot use, and why: without it the wiki would just be missing.
    ...(vaultUnusable ? { vault: vaultUnusable } : {}),
    // The language the skills publish in (ADR 0033), or why the setting cannot be used.
    ...publishedLanguage(cwd),
    // What the orchestrating session sent and the task's session has not read: lth work wait reads it.
    ...(inbox.length > 0 ? { inbox } : {}),
    // What the task's session left pending to publish, by number and kind, never its hash (#119, ADR 0019).
    ...(pending.length > 0 ? { pending } : {}),
    // An automatic compaction held while the task builds (#242): /compact once the task allows.
    ...(held ? { compaction: { held: true, since: held.since, tokens: held.tokens, holdMax: held.holdMax, mode: held.mode } } : {}),
  });
}

/**
 * `lth work drop <issue> --reason <text> [--approve <hash>]` (#165): a task given up, through the user's
 * OK. It goes to done with its reason, never as merged; its worktree goes as lth work done takes it, and
 * its branch only when it holds no commit of its own. The issue is left as it is: it is the user's.
 */
export function dropTask(cwd: string, issue: string, reason: string, approve?: string, stop = false): Result {
  if (reason.trim() === "") throw new LthError("say why the task is dropped", `lth work drop ${issue} --reason "<why>"`);

  const { id } = repoIdentity(cwd);
  const dir = taskDir(id, issue);
  const task = readState(dir);

  if (!task) throw new LthError(`no task for ${issue}`, "lth status lists the tasks", 3);

  if (task.state === "done") throw new LthError(`task ${issue} is already done`, "nothing to drop", 3);

  const hash = createHash("sha256")
    .update(JSON.stringify({ issue, state: task.state, branch: task.branch, reason }), "utf8")
    .digest("hex");
  const plan = { issue, state: task.state, branch: task.branch, worktree: task.worktree ?? null, reason, hash };

  if (approve === undefined)
    return act(
      "preview: show the user the task to drop and why; it changes only with their OK",
      `after the user's OK: lth work drop ${quoted(issue)} --reason ${quoted(reason)} --approve ${hash}`,
      plan,
    );

  if (approve !== hash)
    throw new LthError(
      "the approved hash is not this drop's: the task changed since its preview",
      `preview it again: lth work drop ${quoted(issue)} --reason ${quoted(reason)}`,
      3,
    );

  const external = task.external === true && task.worktree !== undefined;
  const hasWorktree = external || (task.worktree !== undefined && existsSync(task.worktree));

  // A worktree with work not committed is never dropped from under it; one another tool made stays as it is.
  if (hasWorktree && !external) {
    const dirty = git(task.worktree!, "status", "--porcelain");

    if (!dirty.ok || dirty.out !== "")
      throw new LthError(
        `the worktree of ${issue} has changes not committed`,
        `look at them in ${task.worktree}; commit or drop them, then drop the task again`,
        3,
      );
  }

  // Done first, as removing a worktree asks; a removal that fails puts the task back where it was.
  toDone(dir, task);

  let removed: ReturnType<typeof removeWorktree> | undefined;

  if (hasWorktree) {
    try {
      removed = removeWorktree(cwd, id, issue, undefined, stop, false);
    } catch (e) {
      writeState(dir, { ...readState(dir)!, state: task.state });
      appendEvent(dir, { event: "moved", from: "done", to: task.state, why: "the drop's worktree could not be removed" });

      // The way on is the drop's own, never lth work done's: the task is not done.
      const left = e instanceof LthError ? (e.data as { running?: unknown; window?: string } | undefined) : undefined;

      if (e instanceof LthError && left?.window)
        throw new LthError(
          e.message,
          `the user looks at its panes: close the tmux window ${left.window}, then drop it again: lth work drop ${quoted(issue)} --reason ${quoted(reason)} --approve ${hash}`,
          3,
          e.data,
        );

      if (e instanceof LthError && left?.running)
        throw new LthError(
          e.message,
          `stop them, or with the user's OK stop the task's window session and this session's: lth work drop ${quoted(issue)} --reason ${quoted(reason)} --approve ${hash} --stop`,
          3,
          e.data,
        );

      throw new LthError(
        e instanceof Error ? e.message : String(e),
        `fix what it says, then drop it again: lth work drop ${quoted(issue)} --reason ${quoted(reason)} --approve ${hash}`,
        3,
      );
    }
  }

  appendEvent(dir, { event: "dropped", reason });
  // Each finding closes with an outcome, as on closing (#187).
  recordOutcomes(dir);

  // Its own rule for the branch, from the repo's own checkout: only one with no commits of its own goes.
  const branch = external ? "kept: the tool's" : dropBranch(mainWorktree(cwd) ?? cwd, task.branch, task.base);

  return done({
    issue,
    dropped: reason,
    worktree: removed?.removed ?? null,
    branch,
    issueLeft: "open: closing it is the user's",
    ...(removed && "next" in removed ? { next: removed.next } : {}),
  });
}

/** Deletes a dropped task's branch when it holds no commit of its own and is not checked out; otherwise keeps it, and says why. */
function dropBranch(cwd: string, branch: string, base: string): string {
  if (!git(cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).ok) return "none";

  const above = tasksOn(repoIdentity(cwd).id, branch).filter(({ task }) => task.state !== "done");

  if (above.length > 0) return `kept: ${above.map(({ task }) => task.issue).join(", ")} stack on it`;

  if (git(cwd, "symbolic-ref", "--short", "HEAD").out === branch)
    return `kept: it is checked out here; switch to ${base}, then git branch -d ${branch}`;

  const own = ownCommits(cwd, branch, base);

  if (own === undefined) return `kept: its base ${base} is gone, so its own commits cannot be told; delete it by hand if it holds nothing`;

  if (own > 0) return `kept: it has commits of its own (${own})`;

  return git(cwd, "branch", "-D", branch).ok ? "deleted" : "kept: git would not delete it";
}
