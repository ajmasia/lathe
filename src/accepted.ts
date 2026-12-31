/**
 * The texts by others the user accepted for one task (ADR 0047): an agreement, a handover, or the criteria of an issue
 * someone else wrote. Each is kept in the task's state by its author and its exact words, so one edited since counts for
 * nothing until the user accepts it again.
 */
import { createHash } from "node:crypto";
import type { RawComment, RawIssue } from "./contract.ts";
import { visible } from "./others.ts";
import { type Accepted, criteriaOf } from "./task.ts";

/** What of a comment or an issue is accepted: its author, and its words. */
type Written = Pick<RawComment, "id" | "author" | "body">;

export const isAgreement = (c: Pick<RawComment, "body">): boolean =>
  /^#{1,3}\s*(agreement|changes to the agreement|acuerdo|cambios (en el|al|del) acuerdo)\b/i.test(c.body.trim());

/**
 * An issue's body holds more than its criteria, and lathe itself writes there: only they are accepted, and compared. They
 * are read as `specOf` counts them, without hidden characters: read otherwise, one could count that nobody was shown.
 */
export const wordsOf = (kind: Accepted["kind"], w: Written): string => (kind === "issue" ? criteriaOf(visible(w.body)).join("\n") : w.body);

/** What is accepted, sealed: who wrote it and what it says. */
export const sealOf = (kind: Accepted["kind"], w: Written): string =>
  createHash("sha256")
    .update(JSON.stringify([kind, w.id, w.author, wordsOf(kind, w)]), "utf8")
    .digest("hex");

/** Whether the user accepted this text, as it reads now. */
export const countsAs = (accepted: Accepted[], kind: Accepted["kind"], w: Written): boolean =>
  accepted.some((a) => a.kind === kind && a.id === w.id && a.hash === sealOf(kind, w));

/**
 * The accepted texts that read otherwise now. One deleted since is not among them: a deleted agreement stops counting by
 * itself, and a deleted handover was already taken. An issue's criteria matter only while no agreement restates them.
 */
export function changedSince(accepted: Accepted[], issue: RawIssue, issueCounts: boolean): Accepted[] {
  return accepted.filter((a) => {
    if (a.kind === "issue") return issueCounts && a.hash !== sealOf("issue", issue);

    const now = issue.comments.find((c) => c.id === a.id);

    return now !== undefined && a.hash !== sealOf(a.kind, now);
  });
}
