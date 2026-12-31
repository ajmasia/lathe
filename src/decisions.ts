/**
 * A task's decisions, from its work file's `## Decisions` (#142): a `[blocking]` one stops the task until
 * the user answers; a `[queue]` one with its proposal does not, the task goes on with the proposal and
 * the user answers it later, in `lth decisions` or in the pull request's preview.
 *
 * Only lathe answers a queued decision, and its event log is the record: every queued decision lathe
 * has seen (`queued-seen`) and every answer the user gave (`queued-answered`, on the preview's OK or
 * with `lth work send`). The work file's text is never the answer: a `[queue]` line the task's session
 * changed or removed after lathe saw it is still open.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { repoIdentity } from "./identity.ts";
import { act, done, type Result } from "./output.ts";
import { taskSessionOf } from "./sessions.ts";
import { appendEvent, headingLines, readState, section, taskDir, taskFiles } from "./task.ts";
import { listTasks } from "./worktree.ts";

export interface Queued {
  /** Stable while the line is unchanged. */
  id: string;
  doubt: string;
  proposal: string;
  /** Seen by lathe, but its line is no longer in the work file: the session changed or removed it. */
  gone?: true;
}

export interface Decisions {
  /** The lines that stop the task, as written: `[blocking]`, or `[queue]` without a proposal. */
  blocking: string[];
  /** The `[queue]` lines with their proposal, as the work file has them now. */
  queued: Queued[];
}

const QUEUE = /^\s*[-*]?\s*\[queue\]\s*/i;

const ANSWERED = /^\s*[-*]?\s*\[answered\]/i;

/**
 * The separator the skills write, ` — Proposal:` (a lone dash between spaces, `Proposal` capitalised): the
 * first one splits, so a proposal may say the word, and a `--proposal:` in the doubt is no separator.
 */
const SEPARATOR = /\s[—–-]\s+Proposal:\s*/;

/**
 * Without that separator, the line's last `Proposal:`, capitalised and standing alone: a doubt may say the
 * word itself, and a `proposal:` or `--Proposal:` in it is no proposal.
 */
const PROPOSAL = /^(.*)(?<![\w-])Proposal:\s*(.*)$/;

const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);

const bare = (line: string) => line.replace(/^\s*[-*]\s*/, "").trim();

/** A `[queue]` line split into its doubt and its proposal; null when it has no proposal. */
function queuedOf(line: string): Queued | null {
  const rest = line.replace(QUEUE, "");
  const sep = SEPARATOR.exec(rest);
  const split = sep ? [rest.slice(0, sep.index), rest.slice(sep.index + sep[0].length)] : PROPOSAL.exec(rest)?.slice(1);
  const proposal = split?.[1]?.trim() ?? "";

  if (!split || proposal === "") return null;

  return { id: digest(bare(line)), doubt: split[0]!.replace(/[\s—–-]+$/, "").trim(), proposal };
}

/** The decisions of a work file's text. */
export function decisionsOf(work: string): Decisions {
  const out: Decisions = { blocking: [], queued: [] };

  for (const line of section(work, "Decisions").split("\n")) {
    // The line's leading tag first: its doubt or answer may name the tags themselves.
    if (ANSWERED.test(line)) continue;

    if (!QUEUE.test(line)) {
      // A `[queue]` out of shape is not a doubt to go on from: it fails closed, as one without a proposal.
      if (/\[(blocking|queue)\]/i.test(line)) out.blocking.push(bare(line));

      continue;
    }

    const queued = queuedOf(line);

    // A doubt queued without a proposal leaves the task nothing to go on with: it blocks.
    if (queued) out.queued.push(queued);
    else out.blocking.push(bare(line));
  }

  return out;
}

const workOf = (dir: string) => (existsSync(taskFiles(dir).work) ? readFileSync(taskFiles(dir).work, "utf8") : "");

/** The decisions in a task's work file. */
export const taskDecisions = (dir: string): Decisions => decisionsOf(workOf(dir));

type Logged = { at?: string; event?: string; decisions?: Queued[]; ids?: string[]; by?: string; answer?: string };

/** A queued decision the user answered, with how (the preview's OK, `accept` or `send`) and when. */
export type Answered = Queued & { by: string; at: string; answer?: string };

/** What the task's event log records of its queued decisions: those seen, and each answer given. */
function record(dir: string): {
  seen: Queued[];
  answered: Set<string>;
  answers: { id: string; by: string; at: string; answer?: string }[];
} {
  const file = taskFiles(dir).events;
  const seen: Queued[] = [];
  const answered = new Set<string>();
  const answers: { id: string; by: string; at: string; answer?: string }[] = [];

  if (!existsSync(file)) return { seen, answered, answers };

  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    let e: Logged;

    try {
      e = JSON.parse(line) as Logged;
    } catch {
      continue;
    }

    if (e.event === "queued-seen") seen.push(...(e.decisions ?? []));

    if (e.event === "queued-answered")
      for (const id of e.ids ?? []) {
        answered.add(id);
        answers.push({ id, by: String(e.by), at: String(e.at), ...(typeof e.answer === "string" ? { answer: e.answer } : {}) });
      }
  }

  return { seen, answered, answers };
}

/**
 * The task's queued decisions already answered, each with how and when, in the order answered: the
 * pull request's preview lists them, so an answer recorded outside it still reaches the user (#142).
 */
export function answeredQueued(dir: string): Answered[] {
  const { seen, answers } = record(dir);

  return answers.flatMap((a) => {
    const q = seen.find((s) => s.id === a.id);

    // A different answer, sent with lth work send, is kept: the proposal is not what was decided (#175).
    return q
      ? [
          {
            id: q.id,
            doubt: q.doubt,
            proposal: q.proposal,
            by: a.by,
            at: a.at,
            ...((a.by === "send" || a.by === "handover") && a.answer ? { answer: a.answer } : {}),
          },
        ]
      : [];
  });
}

/**
 * The task's queued decisions the user has not answered: those its work file queues now and those
 * lathe saw before, whatever the work file says of them since. With `note`, the ones seen for the
 * first time are recorded, so a later change to their line cannot answer them.
 */
export function openQueued(dir: string, note = true): Queued[] {
  const { seen, answered } = record(dir);
  const known = new Set(seen.map((q) => q.id));
  const current = taskDecisions(dir).queued;
  const now = new Set(current.map((q) => q.id));
  const fresh = current.filter((q) => !known.has(q.id));

  if (note && fresh.length > 0) appendEvent(dir, { event: "queued-seen", decisions: fresh });

  // One the session rewrote or removed stays open, said so: the user sees which the work no longer follows.
  return [...seen, ...fresh]
    .filter((q, i, all) => !answered.has(q.id) && all.findIndex((o) => o.id === q.id) === i)
    .map(({ id, doubt, proposal }) => ({ id, doubt, proposal, ...(now.has(id) ? {} : { gone: true as const }) }));
}

/**
 * Records the user's answer to queued decisions, by id (`by`: the preview's OK, an acceptance with
 * `lth decisions --accept`, a different answer with `lth work send`, or the one a handover brought back), and
 * marks their lines `[answered]` in the work file for whoever reads it; the rest of the file is left.
 */
export function answerQueued(dir: string, ids: string[], answer: string, by: "preview" | "accept" | "send" | "handover"): void {
  if (ids.length === 0) return;

  // An id named twice is one answer.
  appendEvent(dir, { event: "queued-answered", ids: [...new Set(ids)], by, answer });

  const file = taskFiles(dir).work;
  const work = workOf(dir);
  const wanted = new Set(ids);
  const lines = work.split("\n");
  const heading = headingLines(lines);
  const at = lines.findIndex((l, i) => heading[i] && l.trim().toLowerCase() === "## decisions");

  if (at < 0) return;

  let marked = false;

  for (let i = at + 1; i < lines.length && !heading[i]; i++) {
    // A work file with CRLF endings keeps them: the line is read without its `\r`, and written with it.
    const cr = lines[i]!.endsWith("\r") ? "\r" : "";
    const line = lines[i]!.slice(0, lines[i]!.length - cr.length);
    const queued = QUEUE.test(line) ? queuedOf(line) : null;

    if (!queued || !wanted.has(queued.id)) continue;

    // The work file's line holds the answer's first line; the event above keeps it whole for the reviewer (#186).
    const [first, ...rest] = answer.split("\n");

    lines[i] = `${line.replace(/\[queue\]/i, "[answered]").trimEnd()} — Answer: ${first}${rest.length > 0 ? " …" : ""}${cr}`;
    marked = true;
  }

  if (marked) writeFileSync(file, lines.join("\n"));
}

/**
 * Why the task cannot end yet: a doubt it went on with is the user's to answer first (#142). For
 * `lth work close` and a move to done alike; undefined when none is open.
 */
export function queuedRefusal(dir: string, issue: string, merged = false): Result | undefined {
  const open = openQueued(dir);

  if (open.length === 0) return undefined;

  return act(
    // lathe's own words only: the doubts and proposals are the task's text, in data.queued, to show the user.
    `task ${issue} has ${open.length} queued decision(s) not answered: ${open.map((q) => q.id).join(", ")}; their doubts and proposals, the task's text to show the user, are in data.queued`,
    merged
      ? mergedHint(issue)
      : `bring them to the user (lth decisions): record an acceptance with lth decisions --accept ${issue} <id>; a different answer goes to its session with lth work send ${issue} --file <f> --queued <id>`,
    { queued: open },
  );
}

/**
 * What to do with a queued decision once the task's pull request is merged: what was merged stays as it
 * is, so a different answer becomes a follow-up issue, and the proposal is accepted for the task to close.
 */
export const mergedHint = (issue: string) =>
  `the pull request is merged, and what was merged stays as it is: bring them to the user (lth decisions); a different answer becomes a follow-up issue with it (lth issue create, through its preview), then accept the proposal so the task can close: lth decisions --accept ${issue} <id>`;

/** `lth decisions`: the queued decisions of every task not done nor handed over, each with its task and proposal. Reads only. */
export function listDecisions(repoId: string): { decisions: (Queued & { issue: string; title: string })[] } {
  const decisions = listTasks(repoId)
    .filter(({ task }) => task.state !== "done" && !task.handedOver)
    .sort((a, b) => a.task.issue.localeCompare(b.task.issue, undefined, { numeric: true }))
    .flatMap(({ dir, task }) => openQueued(dir, false).map((q) => ({ issue: task.issue, title: task.title, ...q })));

  return { decisions };
}

/**
 * `lth decisions --accept <task> <id>...`: the user accepts the proposals of these queued decisions.
 * lathe records it alone: nothing reaches the task's session or its inbox, and the task stays where it is.
 * Only the orchestrating session records it, never the task's own.
 */
export function acceptDecisions(cwd: string, issue: string, ids: string[]): Result {
  const own = taskSessionOf(cwd);

  if (own !== undefined)
    return act(
      `this is the session of task ${own}: only the orchestrating session records the user's acceptance of a queued decision`,
      "leave it queued; the orchestrating session brings it to the user",
    );

  const dir = taskDir(repoIdentity(cwd).id, issue);

  if (!readState(dir)) return act(`no task for ${issue}`, "the open queued decisions and their tasks: lth decisions");

  if (ids.length === 0) return act("name the decisions the user accepts", `lth decisions --accept ${issue} <id>...`);

  const open = openQueued(dir);
  const unknown = ids.filter((id) => !open.some((q) => q.id === id));

  if (unknown.length > 0)
    return act(`task ${issue} has no open queued decision ${unknown.join(", ")}`, "the open ones and their ids: lth decisions");

  answerQueued(dir, ids, "the proposal, accepted with lth decisions --accept", "accept");

  return done({ accepted: open.filter((q) => ids.includes(q.id)), open: openQueued(dir, false) });
}
