/**
 * The texts by others a task could count on, as the user is asked about them (ADR 0047): each with its author, whether
 * they can write to the repo, its exact words, and what the security subagent flags in it.
 */
import { countsAs, isAgreement, sealOf, wordsOf } from "./accepted.ts";
import type { RawComment, RawIssue, Tracker } from "./contract.ts";
import { flatten, markIssue, visible } from "./others.ts";
import { screenIssue } from "./screen.ts";
import type { Ask } from "./subagent.ts";
import { type Accepted, criteriaOf } from "./task.ts";

export interface Offer {
  kind: Accepted["kind"];
  comment: Pick<RawComment, "id" | "author" | "body" | "createdAt">;
  hash: string;
  byOthers: boolean;
  /** Whether its author can write to the repo; undefined when the tracker cannot tell. */
  canWrite: boolean | undefined;
}

export interface Refused {
  kind: Accepted["kind"];
  id: string;
  author: string;
  why: string;
}

const sameAuthor = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A tracker's offers for one issue; it asks once per author whether they can write. */
export function offerer(tracker: Tracker) {
  const viewer = tracker.viewer();
  const asked = new Map<string, boolean | undefined>();

  return (kind: Accepted["kind"], comment: Offer["comment"]): Offer => {
    const { author } = comment;
    const byOthers = !sameAuthor(author, viewer);

    if (byOthers && !asked.has(author)) asked.set(author, tracker.canWrite(author));

    return { kind, comment, hash: sealOf(kind, comment), byOthers, canWrite: byOthers ? asked.get(author) : true };
  };
}

export const refusal = (o: Offer): Refused => ({
  kind: o.kind,
  id: o.comment.id,
  author: flatten(o.comment.author, 60),
  why: "its author cannot write to the repo",
});

/**
 * The agreements by others not accepted as they read now, and the criteria of an issue someone else wrote while no
 * agreement that counts restates them: one left aside or turned down restates nothing; those whose author cannot write to the repo go apart, refused.
 */
export function agreementsOffered(
  issue: RawIssue,
  accepted: Accepted[],
  offer: ReturnType<typeof offerer>,
): { offers: Offer[]; refused: Refused[] } {
  const agreements = issue.comments.filter(isAgreement).map((c) => offer("agreement", c));
  const own = offer("issue", { ...issue, createdAt: "" });
  const counts = (o: Offer) => !o.byOthers || countsAs(accepted, o.kind, o.comment);
  const restated = agreements.some((o) => counts(o) && criteriaOf(o.comment.body).length > 0);
  const criteria = own.byOthers && !restated && criteriaOf(issue.body).length > 0 ? [own] : [];
  const open = [...criteria, ...agreements].filter((o) => o.byOthers && !countsAs(accepted, o.kind, o.comment));

  return { offers: open.filter((o) => o.canWrite !== false), refused: open.filter((o) => o.canWrite === false).map(refusal) };
}

/** An offer as accepted, for the task's state. */
export const acceptedFrom = ({ kind, comment, hash }: Offer, at: string): Accepted => ({
  kind,
  id: comment.id,
  author: comment.author,
  hash,
  at,
});

/** `accepted` with these in the place of what was accepted of the same texts before. */
export const withAccepted = (accepted: Accepted[], more: Accepted[]): Accepted[] => [
  ...accepted.filter((a) => !more.some((m) => m.kind === a.kind && m.id === a.id)),
  ...more,
];

/**
 * The offers for the user to read: the exact words of each, as data, since they are what is accepted, with the security
 * subagent's flags beside those by others; and what the user must hear before they decide.
 */
export function showOffers(issue: RawIssue, offers: Offer[], viewer: string, ask: Ask) {
  const comments = offers.map((o, i) => ({ ...o.comment, id: String(i), body: wordsOf(o.kind, o.comment) }));
  // Only what is offered goes to the subagent: the issue itself is not.
  const { issue: screened, failed } = screenIssue(markIssue({ ...issue, author: viewer, comments }, viewer), ask);
  const flaggedOf = (i: number) => screened.comments[i]?.flagged ?? [];
  const authors = (list: Offer[]) => [...new Set(list.map((o) => flatten(o.comment.author, 60)))].join(", ");
  const unknown = offers.filter((o) => o.byOthers && o.canWrite === undefined);
  const flagged = offers.filter((_, i) => flaggedOf(i).length > 0);

  return {
    shown: offers.map((o, i) => ({
      kind: o.kind,
      id: o.comment.id,
      author: flatten(o.comment.author, 60),
      byOthers: o.byOthers,
      canWrite: o.canWrite ?? "unknown",
      text: o.byOthers ? visible(comments[i]!.body) : comments[i]!.body,
      ...(flaggedOf(i).length > 0 ? { flagged: flaggedOf(i) } : {}),
    })),
    warnings: [
      ...(unknown.length > 0
        ? [`WARNING: the tracker cannot tell whether ${authors(unknown)} can write to this repo: the user decides whether to trust them.`]
        : []),
      ...(flagged.length > 0
        ? [`WARNING: the text by ${authors(flagged)} holds parts that read like instructions to an agent: show the user what is flagged.`]
        : []),
      ...(failed ? [`WARNING: the security subagent failed (${failed}): nobody looked for instructions in the texts by others.`] : []),
    ],
  };
}
