/**
 * What became of each finding of a task's review (#178), recorded in its event log when the task closes, so
 * `lth metrics` can say how good the reviewer is: fixed by a commit, false (refuted by the verifier or declined by
 * the author), intentional (a decision the user answered), irrelevant (a note delivered as it was) or parked (a
 * blocker the user chose to deliver).
 */
import { type Event, readEvents } from "./metrics.ts";
import { type Finding, LENSES, readReview, type SealedReview } from "./review.ts";
import { MERGED } from "./review-filter.ts";
import { blocks } from "./review-rounds.ts";
import { appendEvent } from "./task.ts";

export const OUTCOMES = ["fixed", "false", "intentional", "irrelevant", "parked"] as const;

export type Outcome = (typeof OUTCOMES)[number];

export interface FindingOutcome {
  lens: string;
  id: string;
  severity: string;
  kind: string;
  outcome: Outcome;
}

/** An earlier finding's outcome from its status; undefined while it is still open. */
function settledAs(status: string): Outcome | undefined {
  if (status.startsWith("fixed")) return "fixed";

  if (status.startsWith("declined") || status.startsWith("refuted")) return "false";

  if (status.startsWith("answered")) return "intentional";

  return undefined;
}

/** A finding still open when the task closed: the user's OK on the preview covered it. */
function leftAs(f: Finding): Outcome {
  if (f.kind === "decision") return "intentional";

  return blocks(f) ? "parked" : "irrelevant";
}

/** The id of the finding a merged one went into. */
const mergedInto = (status: string) => new RegExp(`^${MERGED}: the same defect as (\\S+?),`).exec(status)?.[1];

/**
 * The outcome of a finding found by its id in any lens's last review: settled, or as it was left; one merged takes
 * that of the finding it went into, along the chain, never round a loop.
 */
function outcomeAlong(
  reviews: SealedReview[],
  id: string,
  out: Map<string, FindingOutcome>,
  seen = new Set<string>(),
): Outcome | undefined {
  if (seen.has(id)) return undefined;

  seen.add(id);

  const known = out.get(id)?.outcome;

  if (known) return known;

  const f = reviews.flatMap((r) => [...r.findings, ...r.earlier]).find((x) => x.id === id);

  if (!f) return undefined;

  const status = (f as { status?: string }).status ?? "";
  const into = mergedInto(status);

  if (into) return outcomeAlong(reviews, into, out, seen);

  return settledAs(status) ?? leftAs(f);
}

/**
 * Each finding of the lenses' last reviews, and each blocker a verifier refuted in any round (the sealed review
 * keeps only its last round's), once, with its outcome.
 */
export function outcomesOf(reviews: SealedReview[], events: Event[]): FindingOutcome[] {
  const out = new Map<string, FindingOutcome>();

  const add = (lens: string, f: { id: string; severity?: string; kind?: string }, outcome: Outcome) => {
    if (!out.has(f.id)) out.set(f.id, { lens, id: f.id, severity: f.severity ?? "blocker", kind: f.kind ?? "technical", outcome });
  };

  for (const r of reviews) {
    for (const e of r.earlier) {
      const settled = settledAs(e.status);

      if (settled) add(r.lens, e, settled);
    }

    for (const f of r.findings) add(r.lens, f, leftAs(f));

    for (const f of r.refuted ?? []) add(r.lens, f, "false");
  }

  for (const e of events) {
    if (e.event !== "reviewed" || !Array.isArray(e.refuted)) continue;

    for (const f of e.refuted as { id: string }[]) add(String(e.lens), f, "false");
  }

  // One settled as merged takes the outcome of the finding it went into, along a chain of merges (ADR 0027).
  for (const r of reviews) {
    for (const e of r.earlier) {
      const kept = mergedInto(e.status) ? outcomeAlong(reviews, e.id, out) : undefined;

      if (kept) add(r.lens, e, kept);
    }
  }

  // An earlier finding neither settled nor still listed: carried forward in every round, so never lost here.
  for (const r of reviews) for (const e of r.earlier) add(r.lens, e, leftAs(e));

  return [...out.values()];
}

/** Writes a `finding` event for each finding of the task with its outcome, once: those already recorded are left. */
export function recordOutcomes(dir: string): FindingOutcome[] {
  const events = readEvents(dir);
  const recorded = new Set(events.filter((e) => e.event === "finding").map((e) => String(e.id)));
  const reviews = LENSES.flatMap((lens) => readReview(dir, lens) ?? []);
  const fresh = outcomesOf(reviews, events).filter((o) => !recorded.has(o.id));

  for (const o of fresh) appendEvent(dir, { event: "finding", ...o });

  return fresh;
}
