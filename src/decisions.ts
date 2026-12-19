/**
 * A task's decisions, from its work file's `## Decisions` (#142): a `[blocking]` one stops the task until
 * the user answers; a `[queue]` one with its proposal does not, the task goes on with the proposal and
 * the user answers it later, in `lth decisions` or in the pull request's preview.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { act, type Result } from "./output.ts";
import { headingLines, section, taskFiles } from "./task.ts";
import { listTasks } from "./worktree.ts";

export interface Queued {
  /** Stable while the line is unchanged. */
  id: string;
  doubt: string;
  proposal: string;
}

export interface Decisions {
  /** The lines that stop the task, as written: `[blocking]`, or `[queue]` without a proposal. */
  blocking: string[];
  /** The queued ones not answered yet, each with its proposal. */
  queued: Queued[];
}

const QUEUE = /^\s*[-*]?\s*\[queue\]\s*/i;

const ANSWERED = /^\s*[-*]?\s*\[answered\]/i;

/** The separator the skills write, ` — Proposal:`: the first one splits, so a proposal may say the word. */
const SEPARATOR = /\s+[—–-]+\s*Proposal:\s*/i;

/** Without that separator, the line's last `Proposal:`: a doubt may say the word itself. */
const PROPOSAL = /^(.*)\bProposal:\s*(.*)$/i;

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
      if (/\[blocking\]/i.test(line)) out.blocking.push(bare(line));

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

/**
 * Marks queued decisions `[answered]` in the task's work file with the answer, by id; the rest of the
 * file is left as it is. Returns the ids it marked.
 */
export function answerQueued(dir: string, ids: string[], answer: string): string[] {
  const file = taskFiles(dir).work;
  const work = workOf(dir);

  if (work === "" || ids.length === 0) return [];

  const wanted = new Set(ids);
  const marked: string[] = [];
  const lines = work.split("\n");
  const heading = headingLines(lines);
  const at = lines.findIndex((l, i) => heading[i] && l.trim().toLowerCase() === "## decisions");

  if (at < 0) return [];

  for (let i = at + 1; i < lines.length && !heading[i]; i++) {
    // A work file with CRLF endings keeps them: the line is read without its `\r`, and written with it.
    const cr = lines[i]!.endsWith("\r") ? "\r" : "";
    const line = lines[i]!.slice(0, lines[i]!.length - cr.length);

    if (!QUEUE.test(line)) continue;

    const queued = queuedOf(line);

    if (!queued || !wanted.has(queued.id)) continue;

    lines[i] = `${line.replace(/\[queue\]/i, "[answered]").trimEnd()} — Answer: ${answer}${cr}`;
    marked.push(queued.id);
  }

  if (marked.length > 0) writeFileSync(file, lines.join("\n"));

  return marked;
}

/**
 * Why the task cannot end yet: a doubt it went on with is the user's to answer first (#142). For
 * `lth work close` and a move to done alike; undefined when none is open.
 */
export function queuedRefusal(dir: string, issue: string): Result | undefined {
  const open = taskDecisions(dir).queued;

  if (open.length === 0) return undefined;

  return act(
    `task ${issue} has ${open.length} queued decision(s) not answered: ${open.map((q) => `${q.doubt} (proposal: ${q.proposal})`).join("; ")}`,
    "bring them to the user (lth decisions) and mark each answered in the task's work file, or send a different answer to its session with lth work send",
  );
}

/** `lth decisions`: the queued decisions of every task not done, each with its task and proposal. Reads only. */
export function listDecisions(repoId: string): { decisions: (Queued & { issue: string; title: string })[] } {
  const decisions = listTasks(repoId)
    .filter(({ task }) => task.state !== "done")
    .sort((a, b) => a.task.issue.localeCompare(b.task.issue, undefined, { numeric: true }))
    .flatMap(({ dir, task }) => taskDecisions(dir).queued.map((q) => ({ issue: task.issue, title: task.title, ...q })));

  return { decisions };
}
