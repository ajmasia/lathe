/**
 * The channel that takes the user's answer or a CI failure back to a task's session (ADR 0017):
 * `lth work send`, its inbox, and `lth work wait`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter } from "./agent/adapter.ts";
import type { Forge } from "./contract.ts";
import { CI_ATTEMPTS } from "./deliver-push.ts";
import { prChecks } from "./deliver-ci.ts";
import { answerQueued, mergedHint, openQueued } from "./decisions.ts";
import { git } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { taskSessionOf } from "./sessions.ts";
import { moveTask, readState, refuseHandedOver, taskDir, type TaskState } from "./task.ts";
import { alive } from "./worktree-proc.ts";
import { forgetTurn } from "./worktree-wake.ts";
import { post } from "./orchestrate-publish.ts";
import { sleep } from "./orchestrate-wait.ts";

export interface Message {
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

export const inboxFile = (dir: string) => join(dir, "inbox.jsonl");

const readFile = (dir: string) => join(dir, "inbox.read");

/**
 * While `lth work wait` runs in the task's session: one file per waiting process, its pid and when its
 * wait ends, so a sender knows someone reads what it sends.
 */
export const waitingDir = (dir: string) => join(dir, "inbox.waiting");

/** Whether a `lth work wait` of the task's session runs now: a live pid whose wait has not ended. */
export function waiting(dir: string): boolean {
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

export function messages(dir: string): Message[] {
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

export function taskOf(cwd: string, issue: string): { dir: string; task: TaskState } {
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
 * It is delivered when the session waits for it in `lth work wait`, when a window session idle without
 * waiting is prompted to read it (ADR 0035), or when a background session that has ended is opened again,
 * continuing its conversation, to read it; otherwise it is left in the inbox (ADR 0018).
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

  refuseHandedOver(task);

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
        "The task is back in building: change the work, then the lenses of its tier, the judge and the report again. The user's answer:\n\n";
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

      answerQueued(dir, ids, `the user's, sent with lth work send: ${words.trim()}`, "send");
    },
  );

  return done({ ...sent, task: readState(dir) });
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
      // Its session goes on with the message, whatever hook the agent runs for that turn (ADR 0035).
      forgetTurn(dir);
      markRead(dir, got.at(-1)!.n);

      return done({
        messages: got,
        next: got.some((m) => m.kind === "ci")
          ? "fix the failure, then review with the lenses of its tier, judge and report again"
          : "go on with the answer",
      });
    }

    if (Date.now() + interval > deadline) return act(`nothing sent to task ${issue} yet`, `wait again: lth work wait ${issue}`);

    sleep(interval);
  }
}
