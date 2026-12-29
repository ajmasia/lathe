/** The review's gate before a pull request opens: the lenses its tier asks for, and what goes to the user's preview. */
import { blocks, isNote, severityOf, stillBlocks } from "./review-rounds.ts";
import { deliveredInTask, type Finding, flowsMoved, type Lens, LENSES, readReview, type SealedReview } from "./review.ts";
import { REFUTED } from "./review-filter.ts";

/** A review's blockers its verifiers proved false, in any round, each with the reason (#187). */
const refutedOf = (review: SealedReview): (Finding & { note: string })[] =>
  review.earlier.filter((f) => f.status.startsWith(`${REFUTED}: `)).map(({ status, ...f }) => ({ ...f, note: status }));

/**
 * The reviews a pull request may open with, or why not; returns the decisions for the preview. Only the
 * lenses the change's tier asks for are needed; another lens, run on any commit, still brings its decisions.
 */
export function reviewGate(
  dir: string,
  issue: string,
  head: string,
  spec: string,
  lenses: readonly Lens[],
  forgePoint?: string,
): {
  problem?: string;
  hint?: string;
  decisions: Finding[];
  declined: (Finding & { status: string })[];
  /** Open defects of a lens the tier does not ask for: shown to the user, never blocking (#137); `on`, the commit it ran on when not this one. */
  unrequired: (Finding & { on?: string })[];
  /** Findings that do not block (ADR 0025): a should-fix, a nit, a question, and a blocker the user chose to deliver. */
  notes?: (Finding & { note: string })[];
  summary: { lens: Lens; round: number; head: string; dropped: number }[];
} {
  // A parked task the user chose to deliver: the blockers it was parked on go to the preview as notes; one
  // found later blocks as any other (S1-3, C1-4).
  const notes: (Finding & { note: string })[] = [];
  const decisions: Finding[] = [];
  const declined: (Finding & { status: string })[] = [];
  const unrequired: (Finding & { on?: string })[] = [];
  const summary: { lens: Lens; round: number; head: string; dropped: number }[] = [];

  for (const lens of LENSES) {
    const review = readReview(dir, lens);
    const again = `lth review ${issue} --lens ${lens}`;

    // A lens the tier does not ask for: nothing is asked of it, but all it found is shown, on whatever
    // commit it ran: its open defects (never hidden, never blocking), its declines and its decisions, which
    // the other lens counts as raised and does not raise again.
    if (!lenses.includes(lens)) {
      decisions.push(...(review?.findings.filter((f) => f.kind === "decision") ?? []));

      // One from another commit, or against other criteria, is said to be so: its code may be gone (C6-2).
      const older = review && (review.head !== head || review.spec !== spec) ? { on: review.head } : {};

      unrequired.push(...(review?.findings.filter((f) => f.kind === "technical").map((f) => ({ ...f, ...older })) ?? []));
      // Its questions too, as notes: the required lens may not raise them again (#180); and what its verifier
      // proved false (#187).
      notes.push(
        ...(review?.findings
          .filter((f) => f.kind === "question")
          .map((f) => ({ ...f, ...older, note: "question, in a lens this tier does not ask for" })) ?? []),
        ...(review ? refutedOf(review).map((f) => ({ ...f, ...older })) : []),
      );
      declined.push(...(review?.earlier.filter((f) => f.kind === "technical" && f.status.startsWith("declined")) ?? []));

      continue;
    }

    if (!review)
      return {
        problem: `the task has no ${lens} review`,
        hint: `review it: ${again}`,
        decisions: [],
        declined: [],
        unrequired: [],
        summary,
      };

    if (review.head !== head) {
      return {
        problem: `the ${lens} review looked at ${review.head.slice(0, 7)}, not this commit`,
        hint: `review it again: ${again}`,
        decisions: [],
        declined: [],
        unrequired: [],
        summary,
      };
    }

    if (review.spec !== spec)
      return {
        problem: `the criteria or agreement changed since the ${lens} review`,
        hint: `review it again: ${again}`,
        decisions: [],
        declined: [],
        unrequired: [],
        summary,
      };

    if (flowsMoved(dir, review))
      return {
        problem: `a flow was walked since the ${lens} review, which did not read its record`,
        hint: `review it again: ${again}`,
        decisions: [],
        declined: [],
        unrequired: [],
        summary,
      };

    // The diff it read must start where the pull request does, by the forge's base (S7-1, S8-1): then it holds
    // every file the forge says the pull request changes.
    // A review read from an estimated base never satisfies the gate (#137, S12-2).
    if (forgePoint !== undefined && review.base?.from !== "the forge") {
      return {
        problem: `the ${lens} review read this checkout's base, an estimate, and the gate takes only one read from the forge's`,
        hint: `it now reads from the forge's base: ${again}`,
        decisions: [],
        declined: [],
        unrequired: [],
        summary,
      };
    }

    if (forgePoint !== undefined && review.base?.point !== forgePoint) {
      return {
        problem: `the ${lens} review read the change from ${review.base?.point?.slice(0, 7) ?? "an unknown commit"}, not from where the pull request starts (${forgePoint.slice(0, 7)})`,
        hint: `it now reads from the forge's base: ${again}`,
        decisions: [],
        declined: [],
        unrequired: [],
        summary,
      };
    }

    const delivered = deliveredInTask(dir);
    const open = review.findings.filter((f) => stillBlocks(f, delivered));

    notes.push(
      ...review.findings
        .filter((f) => isNote(f) || (blocks(f) && !stillBlocks(f, delivered)))
        .map((f) => ({
          ...f,
          note: blocks(f)
            ? "a blocker the user chose to deliver"
            : f.kind === "question"
              ? "question"
              : f.older
                ? `${severityOf(f.severity)}, older than the change`
                : severityOf(f.severity),
        })),
      // A blocker the verifier proved false, in any round: the user sees it, with the reason (#176, #187).
      ...refutedOf(review),
    );

    if (open.length > 0) {
      return {
        problem: `the ${lens} review has findings to fix: ${open.map((f) => f.id).join(", ")}`,
        hint: `fix them, then ${again}`,
        decisions: [],
        declined: [],
        unrequired: [],
        summary,
      };
    }

    decisions.push(...review.findings.filter((f) => f.kind === "decision"));
    // The author's word against a defect: the user sees it, with the reason, before their OK.
    declined.push(...review.earlier.filter((f) => f.kind === "technical" && f.status.startsWith("declined")));
    summary.push({ lens, round: review.round, head: review.head, dropped: review.dropped.length });
  }

  return { decisions, declined, unrequired, notes, summary };
}
