/**
 * The orchestrating session's side of ADR 0017: what a task waits for, `lth status --wait` and its
 * notification, and the channel that takes an answer or a CI failure back to a task's session
 * (`lth work send`, `lth work wait`).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter } from "./agent/adapter.ts";
import { getValue, readUserConfig } from "./config.ts";
import type { Forge } from "./contract.ts";
import { CI_ATTEMPTS } from "./deliver-push.ts";
import { prChecks } from "./deliver-ci.ts";
import { answerQueued, mergedHint, openQueued, taskDecisions } from "./decisions.ts";
import { git } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { repoStateDir } from "./paths.ts";
import { publicationOf, publications, writePublication, type Publication } from "./publications.ts";
import { publishComment, publishedBefore, publishIssue, readBody } from "./publish.ts";
import { LENSES, readReview } from "./review.ts";
import { readReport, refuseInTaskSession, taskSessionOf } from "./sessions.ts";
import type { Ask } from "./subagent.ts";
import type { Tracker } from "./contract.ts";
import { appendEvent, moveTask, readState, taskDir, taskFiles, type TaskState } from "./task.ts";
import { alive, listTasks, openTask, taskWindows } from "./worktree.ts";

type Reason = "built" | "blocked" | "decision" | "preview" | "unread" | "stalled";

/** Where the user finds a task's session: its tmux window, its background session and log, or neither. */
interface Where {
  window?: string;
  session?: number;
  log?: string;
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
}

type TaskEvent = { at: string; event: string; [key: string]: unknown };

function eventsOf(dir: string): TaskEvent[] {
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
function whereOf(dir: string, issue: string): Where {
  const opened = eventsOf(dir).findLast((e) => e.event === "opened");

  if (opened?.launcher === "tmux") return { window: `lth-${issue}` };

  if (opened?.launcher === "background")
    return { ...(typeof opened.pid === "number" ? { session: opened.pid } : {}), log: join(dir, "session.log") };

  return {};
}

type Shown = Omit<Publication, "hash" | "preview">;

type Found = { reason: Reason; detail: string; key: string; publication?: Shown };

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
  const found: Found[] = [];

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
  const opened = events.findLast((e) => e.event === "opened");
  const ended = opened?.launcher === "background" && !(typeof opened.pid === "number" && alive(opened.pid));
  const pending = unread(dir);

  if (ended && pending.length > 0)
    found.push({
      reason: "unread",
      detail: `its session ended with ${pending.length} message(s) unread: lth work open ${task.issue} --launcher background`,
      key: `unread:${pending.at(-1)!.n}:${String(opened.pid)}`,
    });

  const approved = new Set(events.filter((e) => e.event === "rounds-reset").map((e) => e.hash));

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
  if (ended && found.length === reviewDecisions.length && stalls(events, task.state))
    found.push({
      reason: "stalled",
      detail: `its session ended with the task ${task.state} and nothing handed over: read its log ${join(dir, "session.log")}`,
      key: `stalled:${String(opened.pid)}:${opened.at}`,
    });

  return found;
}

/** The states a task's session works in: one that ends in them without handing anything over has stalled. */
const STALLS = ["new", "aligned", "building", "built"];

/**
 * Whether a session that ended in this state stalled. Once delivered, only a session opened again after
 * the task moved into its state (`lth work send` after delivery) counts: the first one ended long ago.
 */
function stalls(events: TaskEvent[], state: string): boolean {
  if (STALLS.includes(state)) return true;

  if (state !== "delivering" && state !== "in_review") return false;

  const moved = events.findLastIndex((e) => e.event === "moved" && e.to === state);
  const opened = events.findLastIndex((e) => e.event === "opened");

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

/** What waits now that was not said before, every open task in order. */
const openTasks = (repoId: string) =>
  listTasks(repoId)
    .filter(({ task }) => task.state !== "done")
    .sort((a, b) => a.task.issue.localeCompare(b.task.issue, undefined, { numeric: true }));

function newWaits(repoId: string, seen: Set<string>): (Waiting & { key: string; dir: string })[] {
  return openTasks(repoId).flatMap(({ dir, task }) =>
    waitingOf(dir, task)
      .map((w) => ({ ...w, key: `${task.issue}:${w.key}` }))
      .filter((w) => !seen.has(w.key))
      .map((w) => ({ issue: task.issue, title: task.title, where: whereOf(dir, task.issue), dir, ...w })),
  );
}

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

const whereText = (w: Where) =>
  w.window ? `window ${w.window}` : w.log ? `background session${w.session ? ` ${w.session}` : ""}, log ${w.log}` : "no session opened";

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * `lth status --wait [--timeout <s>]`: returns once a task waits for the user with something not said
 * before (built, blocked, an open decision, a preview), and raises a system notification naming each
 * task and its window or session. Nothing new by the timeout: exit 3, to wait again.
 */
export function waitStatus(repoId: string, opts: { timeout: number }): Result {
  const interval = Number(process.env.LTH_POLL_MS) || 2000;
  const deadline = Date.now() + opts.timeout * 1000;

  for (;;) {
    const { seen, milestones } = readSeen(repoId);

    // The first wait: the milestones of tasks open before it (or before lathe said milestones) are history, not news.
    if (!milestones) {
      newMilestones(repoId, seen).forEach((m) => seen.add(m.key));
      writeSeen(repoId, seen);
    }

    const found = newWaits(repoId, seen);
    const steps = newMilestones(repoId, seen);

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
      if (waits.length === 0) return done({ waits, progress, notified: false, reason: "nothing waits for the user" });

      const body = waits.map((w) => `task ${w.issue} (${w.reason}: ${w.detail}) in ${whereText(w.where)}`).join("\n");
      const shown = notify(`lathe: ${waits.length === 1 ? "a task waits" : `${waits.length} tasks wait`} for you`, body);

      return done({ waits, progress, ...shown });
    }

    if (Date.now() + interval > deadline) return act("no task waits for the user yet", "wait again: lth status --wait");

    sleep(interval);
  }
}

interface Message {
  n: number;
  at: string;
  kind: "answer" | "ci" | "publication";
  text: string;
  failing?: string[];
  pr?: string;
  /** With an answer to queued decisions: which, each with its doubt and proposal. */
  queued?: { id: string; doubt: string; proposal: string }[];
  /** With a publication's result: its number, and its URL once published. */
  publication?: number;
  url?: string;
}

const inboxFile = (dir: string) => join(dir, "inbox.jsonl");
const readFile = (dir: string) => join(dir, "inbox.read");

/**
 * While `lth work wait` runs in the task's session: one file per waiting process, its pid and when its
 * wait ends, so a sender knows someone reads what it sends.
 */
export const waitingDir = (dir: string) => join(dir, "inbox.waiting");

/** Whether a `lth work wait` of the task's session runs now: a live pid whose wait has not ended. */
function waiting(dir: string): boolean {
  if (!existsSync(waitingDir(dir))) return false;

  return readdirSync(waitingDir(dir)).some((name) => {
    try {
      const { pid, until } = JSON.parse(readFileSync(join(waitingDir(dir), name), "utf8")) as { pid?: unknown; until?: unknown };

      return typeof pid === "number" && pid > 0 && typeof until === "number" && Date.now() < until && alive(pid);
    } catch {
      return false;
    }
  });
}

function messages(dir: string): Message[] {
  if (!existsSync(inboxFile(dir))) return [];

  return readFileSync(inboxFile(dir), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Message);
}

const lastRead = (dir: string) => (existsSync(readFile(dir)) ? Number(readFileSync(readFile(dir), "utf8")) || 0 : 0);

/** Marks what was sent to the task read, up to `n`. */
export function markRead(dir: string, n: number): void {
  writeFileSync(readFile(dir), String(n), { mode: 0o600 });
}

/** What was sent to the task and its session has not read yet. */
export function unread(dir: string): Message[] {
  const read = lastRead(dir);

  return messages(dir).filter((m) => m.n > read);
}

function taskOf(cwd: string, issue: string): { dir: string; task: TaskState } {
  const dir = taskDir(repoIdentity(cwd).id, issue);
  const task = readState(dir);

  if (!task) throw new LthError(`no task for ${issue}`, `start it with lth work start ${issue} --worktree`, 3);

  return { dir, task };
}

/** The CI failure caused by the change, from the forge now; anything else is refused with its reason. */
function ciFailure(forge: Forge, cwd: string, task: TaskState): { failing: string[]; pr: string } {
  const issue = task.issue;
  const r = prChecks(forge, cwd, { issue, wait: false, timeout: 1, missingAfter: 600, rerun: false });
  const data = (r.data ?? {}) as {
    state?: string;
    cause?: string;
    attempts?: number;
    checks?: { name: string; state: string }[];
    pr?: { number: string; headSha?: string };
  };
  const checkout = task.worktree && existsSync(task.worktree) ? task.worktree : cwd;
  const head = git(checkout, "rev-parse", "--verify", "--quiet", `refs/heads/${task.branch}`).out;

  // A failure on a commit the branch has moved past may be fixed already: it is the pushed commit's to say.
  if (data.pr?.headSha && head && data.pr.headSha !== head)
    throw new LthError(
      `the pull request carries ${data.pr.headSha.slice(0, 7)}, and the branch is at ${head.slice(0, 7)}`,
      `push the branch first (lth work push ${issue}), then wait for its CI: lth pr checks ${issue} --wait`,
      3,
    );

  if (data.state !== "failing")
    throw new LthError(`CI is ${data.state ?? "not known"}: no failure to send`, r.hint ?? "lth pr checks says where it stands", 3);

  if (["stale-base", "red-on-base", "rerun-starting"].includes(data.cause ?? ""))
    throw new LthError(`the failure is ${data.cause}, not the change's`, r.hint ?? "", 3);

  // Past the CI loop's limit, prChecks's hint already hands the task to the user (#106).
  if ((data.attempts ?? 0) >= CI_ATTEMPTS) throw new LthError(`CI is still failing after ${data.attempts} attempts`, r.hint ?? "", 3);

  return { failing: (data.checks ?? []).filter((c) => c.state === "failure").map((c) => c.name), pr: data.pr?.number ?? "" };
}

/**
 * `lth work send <issue> --file <f> | --ci [--file <f>]`: from the orchestrating session to the task's
 * own session: the user's answer, or a CI failure caused by the change (the task goes back to building).
 * It is delivered when the session waits for it in `lth work wait`, or when a background session that
 * has ended is opened again, continuing its conversation, to read it; otherwise it is left in the inbox
 * (ADR 0018).
 */
export function sendTo(
  forge: () => Forge,
  agent: AgentAdapter,
  cwd: string,
  issue: string,
  opts: { file?: string; ci: boolean; queued?: string[] },
): Result {
  const { dir, task } = taskOf(cwd, issue);

  if (task.state === "done") return act(`task ${issue} is done: its session is gone`, "nothing to send");

  if (!opts.ci && opts.file === undefined) throw new LthError("an answer needs its text", `lth work send ${issue} --file <f>`);

  // The user's answer to queued decisions, named by id: lathe records it, never the task's session (#142).
  const ids = opts.queued ?? [];
  const open = ids.length > 0 ? openQueued(dir) : [];
  const unknown = ids.filter((id) => !open.some((q) => q.id === id));

  const own = ids.length > 0 ? taskSessionOf(cwd) : undefined;

  // The user's answer comes from the orchestrating session: a task's session never answers its own doubts.
  if (own !== undefined)
    return act(
      `this is the session of task ${own}: only the orchestrating session records the user's answer to a queued decision`,
      "leave it queued; the orchestrating session brings it to the user",
    );

  if (opts.ci && ids.length > 0)
    throw new LthError("--queued goes with an answer, not a CI failure", `lth work send ${issue} --file <f> --queued <id>`);

  if (unknown.length > 0)
    return act(`task ${issue} has no open queued decision ${unknown.join(", ")}`, "the open ones and their ids: lth decisions");

  // A different answer sends the task back to building: a blocked task cannot go there until what blocks it is solved.
  if (ids.length > 0 && !["building", "built", "delivering", "in_review"].includes(task.state))
    return act(
      `task ${issue} is ${task.state}: a different answer to a queued decision sends it back to building, which it cannot reach now`,
      `solve what blocks it first (lth resume ${issue}), then send the answer`,
    );

  // Once merged, what was merged stays as it is: a different answer becomes a follow-up issue (#142).
  // The forge only where a pull request can be: a task still building has none to ask about.
  const prMayExist = task.pr !== undefined || ["delivering", "in_review"].includes(task.state);

  if (ids.length > 0 && prMayExist && forge().pullRequest(task.branch)?.state === "merged")
    return act(`task ${issue}'s pull request is merged: a different answer cannot send it back to building`, mergedHint(issue));

  const answers = open.filter((q) => ids.includes(q.id));
  // The answer says itself which doubts it answers and what follows: a subagent is continued with this same text.
  const said =
    answers.length === 0
      ? ""
      : answers.map((q) => `Your queued decision "${q.doubt}" (proposal: ${q.proposal}) is answered.\n`).join("") +
        "The task is back in building: change the work, then both lenses, the judge and the report again. The user's answer:\n\n";
  const words = opts.file !== undefined ? readFileSync(opts.file, "utf8") : "";
  const text = said + words;
  // The forge only for a CI failure: an answer reaches a task whatever its tracker.
  const ci = opts.ci ? ciFailure(forge(), cwd, task) : undefined;

  if (ci && !["building", "built", "in_review"].includes(task.state))
    return act(`task ${issue} is ${task.state}: a CI failure goes back to a task in review`, `lth resume ${issue}`);

  // Back to building from built too: a failure sent again before the fix was pushed finds it built.
  const sent = post(
    agent,
    cwd,
    dir,
    task,
    { kind: ci ? "ci" : "answer", text, ...(ci ?? {}), ...(answers.length > 0 ? { queued: answers } : {}) },
    () => {
      // A different answer to a doubt the task went on with changes what it built: back to building too.
      if (ci && ["built", "in_review"].includes(task.state)) moveTask(dir, "building");

      if (ids.length > 0 && ["built", "delivering", "in_review"].includes(task.state)) moveTask(dir, "building");

      answerQueued(dir, ids, `the user's, sent with lth work send: ${words.trim().split("\n")[0]}`, "send");
    },
  );

  return done({ ...sent, task: readState(dir) });
}

/**
 * A message for the task's session, queued in its inbox before anything else (`then` runs once it is
 * there), then delivered: at once to a session waiting for it, by opening again a background session
 * that has ended, or left in the inbox, saying where it stands.
 */
function post(
  agent: AgentAdapter,
  cwd: string,
  dir: string,
  task: TaskState,
  body: Omit<Message, "n" | "at">,
  then: () => void = () => {},
): { sent: Message; delivered: boolean; detail: string; warning?: string } {
  const issue = task.issue;
  const n = (messages(dir).at(-1)?.n ?? 0) + 1;
  const message = { n, at: new Date().toISOString(), ...body } as Message;

  appendFileSync(inboxFile(dir), JSON.stringify(message) + "\n", { mode: 0o600 });
  then();

  // The message is in the inbox from here: what follows only says whether a session reads it now, or makes sure one does.
  const opened = eventsOf(dir).findLast((e) => e.event === "opened");
  const inbox = `left in the inbox: the task's session reads it with lth resume ${issue} or lth work wait ${issue}`;
  let delivered = false;
  let detail = inbox;
  let warning: string | undefined;

  if (waiting(dir)) {
    delivered = true;
    detail = "its session is waiting for it";
  } else if (opened?.launcher === "tmux") {
    detail =
      task.worktree && taskWindows(issue, task.worktree).length > 0
        ? `${inbox}; its window lth-${issue} is open but not waiting`
        : `${inbox}; its window lth-${issue} is gone: open it again with lth work open ${issue}`;
  } else if (opened?.launcher === "background") {
    if (typeof opened.pid === "number" && alive(opened.pid))
      detail = `${inbox}; its session is still at work, and lth status --wait says so if it ends without reading it`;
    else {
      try {
        openTask(agent, repoIdentity(cwd).id, issue, "background");
        delivered = true;
        detail = "its session was opened again to read it, continuing its conversation";
      } catch (e) {
        warning = `its session could not be opened again (${e instanceof Error ? e.message : String(e)})`;
        detail = `${inbox}; open it again with lth work open ${issue} --launcher background`;
      }
    }
  }

  return { sent: message, delivered, detail, ...(warning ? { warning } : {}) };
}

/**
 * `lth work publish <issue> <n> [--approve <hash> | --reject --file <why>]`: from the orchestrating
 * session, a publication the task's session left pending. Bare, its preview again; with the hash the
 * user approved, published from the exact text they saw; turned down with the user's reason. Either
 * result goes back to the task's session as a message.
 */
export function publishPending(
  tracker: () => Tracker,
  agent: AgentAdapter,
  cwd: string,
  home: string,
  ask: Ask,
  issue: string,
  n: string,
  opts: { approve?: string; reject?: string },
): Result {
  refuseInTaskSession(cwd, "lth work publish");

  const { dir, task } = taskOf(cwd, issue);

  // A closed task's session is gone: what it left pending goes with it.
  if (task.state === "done") return act(`task ${issue} is done: its publications went with its session`, "nothing to publish");

  const p = publicationOf(dir, issue, n);
  const what = p.kind === "comment" ? `the comment on ${p.issue}` : `the issue "${p.title}"`;

  if (p.status !== "pending")
    return act(`publication ${n} of task ${issue} was ${p.status} already${p.url ? `: ${p.url}` : ""}`, "nothing to do", {
      publication: p,
    });

  if (opts.approve !== undefined && opts.reject !== undefined)
    throw new LthError("approve or reject, not both", `lth work publish ${issue} ${n} --approve <hash> | --reject --file <why>`);

  if (opts.reject === "")
    throw new LthError("turning it down needs the user's reason", `lth work publish ${issue} ${n} --reject --file <why>`);

  if (opts.reject !== undefined) {
    const reason = readBody(opts.reject, "the reason").trim();

    writePublication(dir, { ...p, status: "refused", reason });
    appendEvent(dir, { event: "publication-refused", n: p.n, hash: p.hash });

    const sent = post(agent, cwd, dir, task, {
      kind: "publication",
      text: `The user turned down publication ${p.n}, ${what}: ${reason}`,
      publication: p.n,
    });

    return done({ publication: p.n, refused: reason, ...sent });
  }

  // Only a hash its preview gave here: the scanner and the second review ran in this checkout before the user's OK.
  const previewed = eventsOf(dir).some((e) => e.event === "publication-previewed" && e.n === p.n && e.hash === opts.approve);

  if (opts.approve !== undefined && (opts.approve !== p.hash || !previewed))
    return act(
      `that is not a hash the preview of publication ${n} gave in this checkout`,
      `show it to the user first: lth work publish ${issue} ${n}`,
    );

  // From the text the user sees, through the same checks as any publication, run here: the scanner, and
  // the second review on the preview.
  // A comment this publication posted before, whose record could not be written then: said again, not posted
  // twice. Only once an approval of it started: the same text posted earlier by anyone else is not it.
  const approving = eventsOf(dir).find((e) => e.event === "publication-approving" && e.n === p.n && e.hash === p.hash);
  const before =
    opts.approve !== undefined && p.kind === "comment" && approving
      ? publishedBefore(repoIdentity(cwd).id, "comment", p.hash, approving.at)
      : undefined;

  if (before) return published(agent, cwd, dir, task, p, what, { url: before.url, hash: p.hash, posted: false });

  if (opts.approve !== undefined) appendEvent(dir, { event: "publication-approving", n: p.n, hash: p.hash });

  // In a folder of its own, made now: nothing the task's session left in its folder is written through.
  const scratch = mkdtempSync(join(tmpdir(), "lth-publish-"));
  const body = join(scratch, "body.md");

  writeFileSync(body, p.text, { mode: 0o600, flag: "wx" });

  let r: Result;

  try {
    r =
      p.kind === "comment"
        ? publishComment(tracker(), p.issue!, body, opts.approve, cwd, home, ask, p.mentions ?? [])
        : publishIssue(
            tracker(),
            {
              title: p.title!,
              file: body,
              labels: p.labels ?? [],
              assignees: p.assignees ?? [],
              blockedBy: p.blockedBy ?? [],
              ...(p.parent === undefined ? {} : { parent: p.parent }),
            },
            opts.approve,
            cwd,
            home,
            ask,
          );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  // Not published, or stopped before its preview: its way out is here, never the command and file it ran with.
  const out = `preview it again: lth work publish ${issue} ${n}; or turn it down: lth work publish ${issue} ${n} --reject --file <why>`;

  if (opts.approve === undefined) {
    const hash = (r.data as { hash?: unknown } | undefined)?.hash;

    // A preview that stopped (a finding, a label gone): the task's session writes it again once it is turned down.
    if (typeof hash !== "string") return { ...r, hint: out };

    if (hash !== p.hash)
      return act(
        `publication ${n} would publish to another tracker or repo than its session asked for: its hash changed`,
        `turn it down with lth work publish ${issue} ${n} --reject --file <why>, and its session asks again`,
        r.data,
      );

    appendEvent(dir, { event: "publication-previewed", n: p.n, hash });

    return act(
      `${r.error ?? "preview"} (publication ${n} of task ${issue})`,
      `after the user's OK: lth work publish ${issue} ${n} --approve ${p.hash}; or turn it down: lth work publish ${issue} ${n} --reject --file <why>`,
      r.data,
    );
  }

  if (r.code !== 0) return { ...r, hint: out };

  return published(agent, cwd, dir, task, p, what, r.data as Record<string, unknown>);
}

/** Once published: its record, and the result sent to the task's session, even when the record cannot be written. */
function published(
  agent: AgentAdapter,
  cwd: string,
  dir: string,
  task: TaskState,
  p: Publication,
  what: string,
  data: Record<string, unknown>,
): Result {
  const url = String(data.url ?? "");
  const warnings = typeof data.warning === "string" ? [data.warning] : [];

  try {
    writePublication(dir, { ...p, status: "published", url });
    appendEvent(dir, { event: "publication-published", n: p.n, hash: p.hash, url });
  } catch (e) {
    // Published is published: approving it again finds it in the repo's event log and posts nothing.
    warnings.push(`published, but not recorded as publication ${p.n} (${e instanceof Error ? e.message : String(e)})`);
  }

  const sent = post(agent, cwd, dir, task, {
    kind: "publication",
    // An issue lth created before with the same title, labels and text: its preview said so, and nothing new was made.
    text:
      data.created === false
        ? `Publication ${p.n}, ${what}, already existed, created earlier by lth: ${url}; nothing new was created`
        : `Publication ${p.n}, ${what}, was published: ${url}`,
    publication: p.n,
    url,
  });

  return done({
    ...data,
    publication: p.n,
    ...sent,
    ...(warnings.length > 0 ? { warning: [...warnings, sent.warning].filter(Boolean).join(" ") } : {}),
  });
}

/**
 * `lth work wait <issue> [--timeout <s>]`: in the task's session, what the orchestrating session sent
 * and it has not read yet, marked read; nothing by the timeout: exit 3, to wait again.
 */
export function waitFor(cwd: string, issue: string, timeout: number): Result {
  const { dir } = taskOf(cwd, issue);
  const interval = Number(process.env.LTH_POLL_MS) || 2000;
  const deadline = Date.now() + timeout * 1000;

  // Its own file: another wait of the same task neither overwrites nor removes it.
  const mine = join(waitingDir(dir), String(process.pid));

  mkdirSync(waitingDir(dir), { recursive: true, mode: 0o700 });
  writeFileSync(mine, JSON.stringify({ pid: process.pid, until: deadline + interval }), { mode: 0o600 });

  try {
    return waitLoop(dir, issue, interval, deadline);
  } finally {
    rmSync(mine, { force: true });
  }
}

function waitLoop(dir: string, issue: string, interval: number, deadline: number): Result {
  for (;;) {
    const got = unread(dir);

    if (got.length > 0) {
      markRead(dir, got.at(-1)!.n);

      return done({
        messages: got,
        next: got.some((m) => m.kind === "ci")
          ? "fix the failure, then review with both lenses, judge and report again"
          : "go on with the answer",
      });
    }

    if (Date.now() + interval > deadline) return act(`nothing sent to task ${issue} yet`, `wait again: lth work wait ${issue}`);

    sleep(interval);
  }
}
