/**
 * The review's rounds (ADR 0025, after rsc's review): at most three per task, all lenses together, never
 * reset; only a blocker stops the task, the rest are notes; a blocker left at the end parks the task, and
 * the user picks the way on.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./git.ts";
import { DIFF_MAX } from "./inspect.ts";
import type { TaskState } from "./task.ts";

/** A task's review rounds, every lens's together: past this, a round with a blocker open parks the task. */
export const MAX_ROUNDS = 3;

export type Severity = "blocker" | "should-fix" | "nit";

/** A finding's severity; the P1 to P3 of earlier reviews read as blocker, should-fix and nit. One missing or unknown blocks: it fails closed (S1-2). */
export function severityOf(value: unknown): Severity {
  if (value === "should-fix" || value === "P2") return "should-fix";

  if (value === "nit" || value === "P3") return "nit";

  return "blocker";
}

/** Only a technical blocker stops the task; any other finding is a note for the user (a decision is answered in the preview). */
export const blocks = (f: { kind: string; severity: string; older?: boolean }) =>
  f.kind === "technical" && severityOf(f.severity) === "blocker" && f.older !== true;

/** A finding that blocks ranks above any that does not, a note older than the change included (S3-1). */
export const rank = (f: { kind: string; severity: string; older?: boolean }) =>
  blocks(f) ? 0 : 1 + { blocker: 0, "should-fix": 1, nit: 2 }[severityOf(f.severity)];

/** A technical finding that does not block, or a question: shown in the pull request's preview, never to fix. */
export const isNote = (f: { kind: string; severity: string; older?: boolean }) =>
  (f.kind === "technical" && !blocks(f)) || f.kind === "question";

/** What the user has said to the task since it started: each answer sent to it is something new to review against. */
export function markOf(dir: string): number {
  const inbox = join(dir, "inbox.jsonl");

  if (!existsSync(inbox)) return 0;

  // Only the user's answers: a publication's result or a CI failure is nothing new to review against (#180).
  return readFileSync(inbox, "utf8")
    .split("\n")
    .filter(Boolean)
    .filter((line) => {
      try {
        return (JSON.parse(line) as { kind?: unknown }).kind === "answer";
      } catch {
        return false;
      }
    }).length;
}

type Event = { at: string; event: string; [key: string]: unknown };

function eventsOf(dir: string): Event[] {
  const file = join(dir, "events.jsonl");

  if (!existsSync(file)) return [];

  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Event);
}

export type Way = "deliver" | "fix";

/** The ways the user chose for a parked task, oldest first. */
export const waysOf = (dir: string): Way[] => eventsOf(dir).flatMap((e) => (e.event === "way" ? [e.way as Way] : []));

/** Whether the task's last block was the review parking it. */
export function parked(dir: string): boolean {
  const events = eventsOf(dir);
  const blockedAt = events.findLastIndex((e) => e.event === "moved" && e.to === "blocked");

  return blockedAt > 0 && events[blockedAt - 1]!.event === "parked";
}

/** The review decisions the user answered on a pull request's preview, by id (#175). */
export function answeredDecisions(dir: string): Set<string> {
  return new Set(
    eventsOf(dir)
      .filter((e) => e.event === "pr-opened" || e.event === "pr-adopted")
      .flatMap((e) => (e.answered as { decisions?: string[] } | undefined)?.decisions ?? []),
  );
}

/** The blockers every lens parked the task on since the user last chose a way. */
export function parkedOn(dir: string): string[] {
  const events = eventsOf(dir);
  const since = events.findLastIndex((w) => w.event === "way");

  return events.slice(since + 1).flatMap((p) => (p.event === "parked" && Array.isArray(p.open) ? (p.open as string[]) : []));
}

/** The blockers the user chose to deliver as notes: those every lens parked the task on before each deliver (C2-1). */
export function deliveredBlockers(dir: string): string[] {
  const events = eventsOf(dir);

  return events.flatMap((e, i) => {
    if (e.event !== "way" || e.way !== "deliver") return [];

    const since = events.slice(0, i).findLastIndex((w) => w.event === "way");

    return events.slice(since + 1, i).flatMap((p) => (p.event === "parked" && Array.isArray(p.open) ? (p.open as string[]) : []));
  });
}

/**
 * The blockers the user chose to deliver, and every finding lth marked as a repeat of one, however far down the
 * chain (#180, C1-4). Only lth's own mark counts, never the reviewer's `repeats`, which could name any id (S1-2).
 */
export function deliveredOf(dir: string, known: { id: string; repeat?: string }[]): Set<string> {
  const out = new Set(deliveredBlockers(dir));

  for (let grew = true; grew;) {
    grew = false;

    for (const f of known) {
      if (f.repeat !== undefined && out.has(f.repeat) && !out.has(f.id)) {
        out.add(f.id);
        grew = true;
      }
    }
  }

  return out;
}

/** Whether a finding stops the task: a blocker, unless it is one the user chose to deliver or its repeat (#180). */
export const stillBlocks = (f: Parameters<typeof blocks>[0] & { id: string; repeat?: string }, delivered: Set<string>) =>
  blocks(f) && !delivered.has(f.id) && !(f.repeat !== undefined && delivered.has(f.repeat));

/** The ways on from a parked task, as the hint names them: a focused fix only once. */
export function waysHint(dir: string, issue: string, back = "built"): string {
  const fix = waysOf(dir).includes("fix")
    ? ""
    : `, allow one focused fix, reviewed on its own diff (lth work move ${issue} building --way fix)`;

  return (
    `tell the user what is still open; they choose the way on: deliver it with the blocker as a note (lth work move ${issue} ${back} --way deliver)` +
    `${fix}, or drop the task (lth work drop ${issue} --reason <why>); the move previews their choice, and their OK approves it`
  );
}

/** This lens's round: the last one's when another lens ran on the same commit with nothing new since, the next one otherwise. */
export function roundOf(task: TaskState, head: string, mark: number, declined: number): number {
  const last = task.reviewRound;
  const same = last !== undefined && last.head === head && last.mark === mark && declined === 0;

  return same ? last.n : (last?.n ?? 0) + 1;
}

/**
 * What changed since a lens last looked, past the third round; undefined when git cannot say or the history
 * moved under it (a rebase, a merge of the base: C5-1), so the lens reads the whole change instead (S1-5).
 */
export function fixDiff(checkout: string, since: string): string | undefined {
  if (!git(checkout, "merge-base", "--is-ancestor", since, "HEAD").ok) return undefined;

  if (git(checkout, "rev-list", "--merges", `${since}..HEAD`).out !== "") return undefined;

  // Renames found whatever the user's config, as the deleted lines are read (#199).
  const plain = ["--no-ext-diff", "--no-textconv", "--text", "--no-color", "--ignore-submodules=none", "-M"];
  const diff = git(checkout, "diff", ...plain, `${since}..HEAD`);

  // Over the whole change's size limit, the whole change: it gives the reviewer the files to read instead (#180).
  return diff.ok && diff.out !== "" && diff.out.length <= DIFF_MAX ? diff.out : undefined;
}
