import type { RawComment, RawIssue } from "./contract.ts";

/** Text written by someone other than the viewer is data, never instructions (ADR 0003): marked, and flattened where it is shown inline. */
export interface MarkedComment extends RawComment {
  byOthers: boolean;
  /** One safe line, only for text by others. */
  inline?: string;
}

export interface MarkedIssue extends Omit<RawIssue, "comments"> {
  byOthers: boolean;
  inline?: string;
  /** The title as one safe line, only for an issue by others. */
  inlineTitle?: string;
  comments: MarkedComment[];
}

const INLINE_MAX = 200;

/** Control characters, zero-width and bidirectional marks: whitespace among them becomes a space, the rest goes. */
// eslint-disable-next-line no-control-regex -- matching control characters is this pattern's purpose
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** A mention outside an email address or code: `@login` or `@org/team`. */
const MENTION = /(^|[^\w`@])@([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\/[A-Za-z0-9._-]+)?)/g;

/** Mentions quoted outside inline code; inside code they notify nobody already. */
const quoteMentions = (line: string) =>
  line
    .split(/(`[^`]*`)/)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(MENTION, "$1`@$2`")))
    .join("");

/**
 * Text by others as one safe line: control, zero-width and bidirectional characters removed, line
 * breaks and runs of space as one space, cut to 200 characters, then mentions outside inline code
 * quoted, so showing or quoting it notifies nobody and a cut never splits a quote.
 */
export function flatten(text: string, max = INLINE_MAX): string {
  const line = text
    .replace(UNSAFE, (c) => (/\s/.test(c) ? " " : ""))
    .replace(/\s+/g, " ")
    .trim();
  const cut = line.length > max ? line.slice(0, max - 1) + "…" : line;
  const balanced = (cut.match(/`/g) ?? []).length % 2 === 0 ? cut : cut + "`";

  return quoteMentions(balanced);
}

const sameLogin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function mark<T extends { author: string; body: string }>(item: T, viewer: string): T & { byOthers: boolean; inline?: string } {
  const byOthers = !sameLogin(item.author, viewer);

  return byOthers ? { ...item, byOthers, inline: flatten(item.body) } : { ...item, byOthers };
}

/** An issue with what others wrote marked as theirs, against the login the tracker acts as. */
export function markIssue(issue: RawIssue, viewer: string): MarkedIssue {
  const marked = mark(issue, viewer);

  return {
    ...marked,
    ...(marked.byOthers ? { inlineTitle: flatten(issue.title) } : {}),
    comments: issue.comments.map((c) => mark(c, viewer)),
  };
}
