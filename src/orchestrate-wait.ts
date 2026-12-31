/**
 * The orchestrating session's side of ADR 0017: what a task waits for, and `lth status --wait` with its
 * milestones and notification.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getValue, readUserConfig } from "./config.ts";
import type { Forge } from "./contract.ts";
import { openQueued, taskDecisions } from "./decisions.ts";
import { git } from "./git.ts";
import { forgeWarnings, pullWaits, type PullWait } from "./orchestrate-pulls.ts";
import { act, done, type Result } from "./output.ts";
import { repoStateDir } from "./paths.ts";
import { publications, type Publication } from "./publications.ts";
import { LENSES, readReview } from "./review.ts";
import { readReport } from "./sessions.ts";
import { taskFiles, type TaskState } from "./task.ts";
import { listTasks } from "./worktree.ts";
import { lastCallAt, promptsOf } from "./worktree-ask.ts";
import { alive } from "./worktree-proc.ts";
import { reused, windowsOf } from "./worktree-window.ts";
import { unread, waiting } from "./orchestrate-send.ts";

/** How long a window session may leave a message unread, its task quiet, before the user hears of it (#210). */
export const UNREAD_AFTER_MS = 10 * 60_000;

/** How long a window session may do nothing before the user hears of it (#328): longer than a long test run or review. */
export const QUIET_AFTER_MS = 20 * 60_000;

type Reason = "built" | "blocked" | "decision" | "preview" | "unread" | "stalled" | "permission" | "quiet" | "gone" | PullWait["reason"];

/**
 * Where the user finds a task's session: its tmux window, its background session and log, or the worktree one lathe
 * did not open works in; nothing when none was opened.
 */
interface Where {
  window?: string;
  session?: number;
  log?: string;
  worktree?: string;
}

export interface Waiting {
  issue: string;
  title: string;
  reason: Reason;
  detail: string;
  where: Where;
  /** With `built`: what its session handed over (ADR 0018). */
  report?: { summary: string; pullRequest: string; decisions: string };
  /**
   * With a pending publication: what it is and its exact text (#119). Never its hash or what the task's
   * session said beside it: those come from its preview in the main checkout, `lth work publish <id> <n>`.
   */
  publication?: Shown;
  /** With `merged` and `closed`: the pull request. */
  pr?: PullWait["pr"];
}

type TaskEvent = { at: string; event: string; [key: string]: unknown };

export function eventsOf(dir: string): TaskEvent[] {
  const file = taskFiles(dir).events;

  if (!existsSync(file)) return [];

  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as TaskEvent];
      } catch {
        return [];
      }
    });
}

/** Whether lathe only gave what to start the session with, and someone else runs it: the user, or another tool. */
export const isHanded = (opened: TaskEvent | undefined): boolean => opened?.launcher === "print" || opened?.launcher === "external";

/**
 * Whether a session lathe opened is gone: its process ended, or its pid is another's now. A subagent has no process of
 * its own, so an opening after it takes its place; any other recorded without one counts as alive.
 */
function gone({ launcher, pid, started }: TaskEvent): boolean {
  if (typeof pid !== "number") return launcher === "subagent";

  return !alive(pid) || (typeof started === "string" && reused({ pid, started }));
}

/**
 * The task's session, as it was last opened in the worktree it has now. One lathe did not start (`print`, `external`)
 * takes the place of one it opened only once that one is gone (ADR 0037). With `external`, the task's worktree is
 * another tool's: its session is too, even when `lth work open` never gave its text.
 */
export function lastOpened(events: TaskEvent[], external = false): TaskEvent | undefined {
  const opened = events.slice(events.findLastIndex((e) => e.event === "worktree") + 1).filter((e) => e.event === "opened");
  const own = opened.filter((e) => !isHanded(e));
  const last = opened.at(-1);
  const handed = isHanded(last) ? last : external ? { at: "", event: "opened", launcher: "external" } : undefined;

  if (!handed) return own.at(-1);

  // Of several opened, any whose process still runs; without one, the last, unless it is gone.
  const running = own.findLast((e) => typeof e.pid === "number" && !gone(e));

  return running ?? own.slice(-1).find((e) => !gone(e)) ?? handed;
}

/**
 * When a built task is ready to deliver: once its session reported on the branch's HEAD (the judge and
 * the review ran after the move to built). A task without its own worktree has no task session to hand
 * over from: it is delivered where it was built.
 */
function builtKey(dir: string, task: TaskState): string | undefined {
  if (!task.worktree) return undefined;

  const report = readReport(dir);
  const head = existsSync(task.worktree) ? git(task.worktree, "rev-parse", "--verify", "--quiet", `refs/heads/${task.branch}`).out : "";

  return report && head && report.head === head ? `built:${report.head}:${report.at}` : undefined;
}

const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);

/** The task's session, from the last time it was opened. */
function whereOf(dir: string, task: TaskState): Where {
  const opened = lastOpened(eventsOf(dir), task.external);

  if (opened?.launcher === "tmux") return { window: `lth-${task.issue}` };

  if (isHanded(opened) && task.worktree) return { worktree: task.worktree };

  if (opened?.launcher === "background")
    return { ...(typeof opened.pid === "number" ? { session: opened.pid } : {}), log: join(dir, "session.log") };

  return {};
}

/** Where a session lathe did not open runs, in words. */
export const handedTo = (opened: TaskEvent | undefined, task: TaskState): string =>
  `${opened?.launcher === "external" ? "run by another tool" : "run by the user from the printed command"} in ${task.worktree ?? "its worktree"}`;

/** What the user does for that session to read its inbox: the prompt hook tells it, once a turn starts. */
export const giveTurn = (opened: TaskEvent | undefined, task: TaskState): string =>
  opened?.launcher === "external"
    ? "give it a turn in the tool, with any prompt, and it is told to read them"
    : `give it a turn, with any prompt, and it is told to read them; if none runs, lth work open ${task.issue}`;

type Shown = Omit<Publication, "hash" | "preview">;

type Found = { reason: Reason; detail: string; key: string; publication?: Shown; pr?: PullWait["pr"] };

/** A publication as `lth status --wait` gives it. */
const shown = (p: Publication): Shown => {
  const rest: Partial<Publication> = { ...p };

  delete rest.hash;
  delete rest.preview;

  return rest as Shown;
};

/**
 * What the task waits for from the user, each with a key that changes only when it is new: an arrival
 * at built or blocked (the move that brought it), an open decision (a `[blocking]` line in its work file
 * or a review decision for the user) and a preview raised in its session and not approved yet.
 */
export function waitingOf(dir: string, task: TaskState): Found[] {
  const events = eventsOf(dir);
  // Its session stopped until the user answers in its window: lathe never does (ADR 0048).
  const found: Found[] = promptsOf(dir).map((p) => ({
    reason: "permission",
    detail: `its window lth-${task.issue} waits at a permission prompt: ${p.asks}`,
    key: `permission:${p.name}`,
  }));

  if (task.state === "blocked") {
    const arrived = events.findLast((e) => e.event === "moved" && e.to === "blocked");

    found.push({
      reason: "blocked",
      detail: `blocked, from ${task.before ?? "an earlier state"}`,
      key: `blocked:${arrived?.at ?? task.updatedAt}`,
    });
  }

  if (task.state === "built") {
    const ready = builtKey(dir, task);

    if (ready) found.push({ reason: "built", detail: "built: ready to deliver", key: ready });
  }

  // A queued decision with its proposal does not wait: the task goes on with it (a milestone, #142).
  for (const text of taskDecisions(dir).blocking) found.push({ reason: "decision", detail: text, key: `decision:${digest(text)}` });

  // A review's decision is left for the preview: its session goes on building, so it hands nothing over.
  const reviewDecisions: Found[] = LENSES.flatMap((lens) =>
    (readReview(dir, lens)?.findings ?? [])
      .filter((f) => f.kind === "decision")
      .map((f) => ({ reason: "decision" as const, detail: `${lens} review: ${f.title}`, key: `decision:${f.id}` })),
  );

  found.push(...reviewDecisions);

  // A background session that ended before it read what was sent: nothing reads it until it is opened again.
  const opened = lastOpened(events, task.external);
  const ended = opened?.launcher === "background" && !(typeof opened.pid === "number" && alive(opened.pid));
  const pending = unread(dir);

  if (ended && pending.length > 0)
    found.push({
      reason: "unread",
      detail: `its session ended with ${pending.length} message(s) unread: lth work open ${task.issue} --launcher background`,
      key: `unread:${pending.at(-1)!.n}:${String(opened.pid)}`,
    });

  const quiet = (at: string | undefined) => !at || Date.parse(at) <= Date.now() - UNREAD_AFTER_MS;
  const windowed = opened?.launcher === "tmux" && pending.length > 0 && !waiting(dir);

  // A window session that does not read: its window gone, or open (or tmux silent) with no wait and its task quiet a while (#210).
  const windows = windowed && task.worktree ? windowsOf(task.issue, task.worktree) : [];

  if (windowed && windows?.length === 0)
    found.push({
      reason: "unread",
      detail: `its window lth-${task.issue} is gone with ${pending.length} message(s) unread: lth work open ${task.issue}`,
      key: `unread:${pending.at(-1)!.n}:gone`,
    });

  const overdue = pending.filter((m) => quiet(m.at));

  if (windowed && windows?.length !== 0 && overdue.length > 0 && quiet(events.at(-1)?.at))
    found.push({
      reason: "unread",
      detail: `its window lth-${task.issue} ${windows ? "is open and" : "(tmux did not answer)"} has left ${overdue.length} message(s) unread for ${UNREAD_AFTER_MS / 60_000} minutes, with nothing new in its task`,
      // Keyed by the newest message overdue: a later one is said once it is overdue too.
      key: `unread:${overdue.at(-1)!.n}:window`,
    });

  // A session lathe did not open: nothing says whether it runs, and only a turn started there tells it (ADR 0037).
  if (isHanded(opened) && overdue.length > 0 && !waiting(dir) && quiet(events.at(-1)?.at))
    found.push({
      reason: "unread",
      detail: `its session, ${handedTo(opened, task)}, has left ${overdue.length} message(s) unread for ${UNREAD_AFTER_MS / 60_000} minutes, with nothing new in its task: ${giveTurn(opened, task)}`,
      key: `unread:${overdue.at(-1)!.n}:handed`,
    });

  // Sent to a task whose worktree has no session: one of an earlier worktree reads nothing here.
  if (!opened && task.worktree && overdue.length > 0 && !waiting(dir) && quiet(events.at(-1)?.at))
    found.push({
      reason: "unread",
      detail: `${overdue.length} message(s) wait unread and no session was opened in its worktree: lth work open ${task.issue}`,
      key: `unread:${overdue.at(-1)!.n}:none`,
    });

  const approved = new Set(events.filter((e) => e.event === "rounds-reset" || e.event === "way").map((e) => e.hash));

  for (const e of events) {
    if (e.event === "preview" && typeof e.hash === "string" && !approved.has(e.hash))
      found.push({ reason: "preview", detail: `${String(e.what ?? "a preview")}: approve hash ${e.hash}`, key: `preview:${e.hash}` });
  }

  for (const p of publications(dir).filter((x) => x.status === "pending"))
    found.push({
      reason: "preview",
      detail: `${p.kind === "comment" ? `a comment on ${p.issue}` : `a new issue, ${p.title}`}: show it with lth work publish ${task.issue} ${p.n}`,
      key: `publication:${p.n}:${p.hash}`,
      publication: shown(p),
    });

  // A background session that ended handing nothing over (no fresh report, no block, nothing to answer
  // or read): nothing goes on until the user decides (#121). Said once per session.
  if (ended && found.length === reviewDecisions.length && stalls(events, opened, task.state))
    found.push({
      reason: "stalled",
      detail: `its session ended with the task ${task.state} and nothing handed over: read its log ${join(dir, "session.log")}`,
      key: `stalled:${String(opened.pid)}:${opened.at}`,
    });

  // A window session that does nothing, whatever the cause, or whose window is gone. In review, the task waits for the merge.
  const last = Math.max(lastCallAt(dir), Date.parse(events.at(-1)?.at ?? "") || 0);
  const idle = opened?.launcher === "tmux" && task.state !== "in_review" && last <= Date.now() - QUIET_AFTER_MS;

  if (idle && found.length === 0 && !waiting(dir)) {
    const isGone = task.worktree !== undefined && windowsOf(task.issue, task.worktree)?.length === 0;
    const since = `for ${QUIET_AFTER_MS / 60_000} minutes, with the task ${task.state}`;

    found.push({
      reason: isGone ? "gone" : "quiet",
      detail: isGone
        ? `its window lth-${task.issue} is gone, and nothing was done ${since}: lth work open ${task.issue}`
        : `its window lth-${task.issue} has done nothing ${since}`,
      key: `${isGone ? "gone" : "quiet"}:${last}`,
    });
  }

  return found;
}

/** The states a task's session works in: one that ends in them without handing anything over has stalled. */
const STALLS = ["new", "aligned", "building", "built"];

/**
 * Whether a session that ended in this state stalled. Once delivered, only a session opened again after
 * the task moved into its state (`lth work send` after delivery) counts: the first one ended long ago.
 */
function stalls(events: TaskEvent[], session: TaskEvent, state: string): boolean {
  if (STALLS.includes(state)) return true;

  if (state !== "delivering" && state !== "in_review") return false;

  const moved = events.findLastIndex((e) => e.event === "moved" && e.to === state);
  const opened = events.lastIndexOf(session);

  return moved >= 0 && opened > moved;
}

const seenFile = (repoId: string) => join(repoStateDir(repoId), "orchestrator.json");

/**
 * What was said before, and whether milestones were said already: a file from before them (or none)
 * makes the next wait take the milestones there are as history, not as news.
 */
function readSeen(repoId: string): { seen: Set<string>; milestones: boolean } {
  try {
    const saved = JSON.parse(readFileSync(seenFile(repoId), "utf8")) as { seen: string[]; milestones?: boolean };

    return { seen: new Set(saved.seen), milestones: saved.milestones === true };
  } catch {
    return { seen: new Set(), milestones: false };
  }
}

function writeSeen(repoId: string, seen: Set<string>): void {
  mkdirSync(repoStateDir(repoId), { recursive: true, mode: 0o700 });
  writeFileSync(seenFile(repoId), JSON.stringify({ milestones: true, seen: [...seen] }, null, 2) + "\n", { mode: 0o600 });
}

/** The repo's open tasks, in order; one handed over is another machine's, and waits for nothing here. */
const openTasks = (repoId: string) =>
  listTasks(repoId)
    .filter(({ task }) => task.state !== "done" && !task.handedOver)
    .sort((a, b) => a.task.issue.localeCompare(b.task.issue, undefined, { numeric: true }));

type NewWait = Waiting & { key: string; dir: string };

/** Those of a task's waits not said before, with the task and where its session is. */
const unsaid = (dir: string, task: TaskState, found: Found[], seen: Set<string>): NewWait[] =>
  found
    .map((w) => ({ ...w, key: `${task.issue}:${w.key}` }))
    .filter((w) => !seen.has(w.key))
    .map((w) => ({ issue: task.issue, title: task.title, where: whereOf(dir, task), dir, ...w }));

/** What waits now that was not said before, every open task in order. */
const newWaits = (repoId: string, seen: Set<string>): NewWait[] =>
  openTasks(repoId).flatMap(({ dir, task }) => unsaid(dir, task, waitingOf(dir, task), seen));

/** The pull requests merged or closed that were not said before, when the forge is due to be asked (#212). */
const newPulls = (repoId: string, seen: Set<string>, forgeOf: () => Forge): NewWait[] =>
  pullWaits(repoId, openTasks(repoId), forgeOf).flatMap(({ dir, task, ...w }) => unsaid(dir, task, [w], seen));

/** A step of a task the user hears about without being asked anything (#119). */
export interface Milestone {
  issue: string;
  title: string;
  at: string;
  milestone: string;
  detail: string;
}

/** The moves the user hears about; the rest (delivering, in review, done) come from the orchestrating session itself. */
const MILESTONES = ["aligned", "building", "blocked", "built"];

const count = (v: unknown) => (Array.isArray(v) ? v.length : 0);

/**
 * The task's milestones, from its event log: its moves to aligned, building, blocked and built, and each
 * judge and review round with what it found. Keyed by their place in the log, which only grows.
 */
export function milestonesOf(dir: string): { at: string; milestone: string; detail: string; key: string }[] {
  return eventsOf(dir).flatMap((e, i) => {
    const key = `progress:${i}:${e.at}`;

    if (e.event === "moved" && MILESTONES.includes(String(e.to)))
      return [{ at: e.at, milestone: String(e.to), detail: `moved to ${String(e.to)} from ${String(e.from)}`, key }];

    if (e.event === "judged") {
      const open = [
        typeof e.criteria === "number" && `${e.criteria - count(e.notMet) - count(e.unverifiable)} of ${e.criteria} criteria met`,
        count(e.notMet) > 0 && `${count(e.notMet)} not met`,
        count(e.unverifiable) > 0 && `${count(e.unverifiable)} unverifiable`,
      ].filter(Boolean);

      return [
        {
          at: e.at,
          milestone: "judge",
          detail: `judge round ${String(e.round)}: ${open.length > 0 ? open.join(", ") : "every criterion met"}`,
          key,
        },
      ];
    }

    if (e.event === "compaction-held")
      return [
        {
          at: e.at,
          milestone: "compaction",
          detail: `an automatic compaction is held while it builds (${String(e.mode)}, context ${String(e.tokens)} of ${String(e.holdMax)} tokens)`,
          key,
        },
      ];

    if (e.event === "reviewed")
      return [
        {
          at: e.at,
          milestone: "review",
          detail: `${String(e.lens)} review round ${String(e.round)}: ${count(e.technical)} technical finding(s), ${count(e.decisions)} decision(s)`,
          key,
        },
      ];

    return [];
  });
}

/** The task's queued decisions as milestones: the user hears of them without being asked yet (#142). */
const queuedMilestones = (dir: string) =>
  openQueued(dir).map((q) => ({
    at: new Date().toISOString(),
    milestone: "queued",
    detail: `${q.doubt} — Proposal: ${q.proposal}`,
    key: `queued:${q.id}`,
  }));

/** The milestones not said before, every open task in order. */
function newMilestones(repoId: string, seen: Set<string>): (Milestone & { key: string })[] {
  return openTasks(repoId).flatMap(({ dir, task }) =>
    [...milestonesOf(dir), ...queuedMilestones(dir)]
      .map((m) => ({ ...m, key: `${task.issue}:${m.key}` }))
      .filter((m) => !seen.has(m.key))
      .map((m) => ({ issue: task.issue, title: task.title, ...m })),
  );
}

/** The user's notifier as a command: theirs in `notify.command`, else the system's own, or none. */
function notifier(title: string, body: string): string[] | "none" | undefined {
  const raw = getValue(readUserConfig(), "notify.command");

  if (raw === "none") return "none";

  if (typeof raw === "string" && raw.trim() !== "") return [...raw.trim().split(/\s+/), title, body];

  if (process.platform === "linux") return ["notify-send", title, body];

  if (process.platform === "darwin") {
    const quote = (s: string) => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

    return ["osascript", "-e", `display notification ${quote(body)} with title ${quote(title)}`];
  }

  return undefined;
}

/** A system notification: whether it was shown, and why not when it was not. Never fails the command. */
export function notify(title: string, body: string): { notified: boolean; reason?: string } {
  const command = notifier(title, body);

  if (command === "none") return { notified: false, reason: "notify.command is none" };

  if (!command)
    return { notified: false, reason: `no notifier for ${process.platform}: set one with lth config --user set notify.command <cmd>` };

  const r = spawnSync(command[0]!, command.slice(1), { encoding: "utf8", timeout: 10_000 });

  if (r.status === 0) return { notified: true };

  return {
    notified: false,
    reason: `${command[0]} could not run (${(r.error?.message || r.stderr || `exit ${r.status}`).trim().split("\n")[0]}): set notify.command with lth config --user set`,
  };
}

function whereText(w: Where): string {
  if (w.window) return `window ${w.window}`;

  if (w.log) return `background session${w.session ? ` ${w.session}` : ""}, log ${w.log}`;

  return w.worktree ? `its session in ${w.worktree}` : "no session opened";
}

export const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * `lth status --wait [--timeout <s>]`: returns once a task waits for the user with something not said
 * before (built, blocked, an open decision, a preview, a permission prompt, a window quiet or gone, its pull request
 * merged or closed), and raises a system notification naming each task and its window or session. Nothing new by the timeout: exit 3, to
 * wait again. A forge that did not answer is a warning beside either.
 */
export function waitStatus(repoId: string, opts: { timeout: number }, forgeOf: () => Forge): Result {
  const interval = Number(process.env.LTH_POLL_MS) || 2000;
  const deadline = Date.now() + opts.timeout * 1000;

  const warned = () => {
    const warnings = forgeWarnings(repoId, openTasks(repoId));

    return warnings.length > 0 ? { warnings } : {};
  };

  for (;;) {
    const { seen, milestones } = readSeen(repoId);

    // The first wait: the milestones of tasks open before it (or before lathe said milestones) are history, not news.
    if (!milestones) {
      newMilestones(repoId, seen).forEach((m) => seen.add(m.key));
      writeSeen(repoId, seen);
    }

    const found = newWaits(repoId, seen);
    const steps = newMilestones(repoId, seen);

    // The forge last, and only when nothing else is new: a slow one never holds up what the task's files say.
    if (found.length === 0 && steps.length === 0) found.push(...newPulls(repoId, seen, forgeOf));

    if (found.length > 0 || steps.length > 0) {
      [...found, ...steps].forEach((w) => seen.add(w.key));
      writeSeen(repoId, seen);

      const waits: Waiting[] = found.map((w) => {
        const report = w.reason === "built" ? readReport(w.dir) : undefined;

        return {
          issue: w.issue,
          title: w.title,
          reason: w.reason,
          detail: w.detail,
          where: w.where,
          ...(report ? { report: { summary: report.summary, pullRequest: report.pullRequest, decisions: report.decisions } } : {}),
          ...(w.publication ? { publication: w.publication } : {}),
          ...(w.pr ? { pr: w.pr } : {}),
        };
      });
      const progress: Milestone[] = steps.map((m) => ({
        issue: m.issue,
        title: m.title,
        at: m.at,
        milestone: m.milestone,
        detail: m.detail,
      }));

      // Only what waits for the user interrupts them; milestones are for the orchestrating session to sum up.
      if (waits.length === 0) return done({ waits, progress, notified: false, reason: "nothing waits for the user", ...warned() });

      // What a prompt asks may hold a path or a command: the notification says only that it waits.
      const why = (w: Waiting) => (w.reason === "permission" ? w.reason : `${w.reason}: ${w.detail}`);
      const body = waits.map((w) => `task ${w.issue} (${why(w)}) in ${whereText(w.where)}`).join("\n");
      const shown = notify(`lathe: ${waits.length === 1 ? "a task waits" : `${waits.length} tasks wait`} for you`, body);

      return done({ waits, progress, ...shown, ...warned() });
    }

    if (Date.now() + interval > deadline) return act("no task waits for the user yet", "wait again: lth status --wait", warned());

    sleep(interval);
  }
}
