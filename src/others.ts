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

/**
 * Control characters, format characters (zero-width, bidirectional marks, Unicode tag characters
 * used to hide text from people but not from models) and every character Unicode says to ignore by
 * default (variation selectors, fillers): whitespace among them becomes a space, the rest goes.
 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;

/** An at sign that would start a mention: not inside a word or an email address (`@@login` counts). */
const MENTION = /(^|\W)@(?=[A-Za-z0-9])/g;

/** An at sign written as an HTML entity, which a forge decodes before it looks for mentions. */
const AT_ENTITY = /&(?:#0*64|#x0*40|commat);/gi;

/**
 * Text by others as one safe line: control, zero-width and bidirectional characters removed, line
 * breaks and runs of space as one space, cut to 200 characters, and every mention disarmed by a
 * full-width at sign, which no forge reads as a mention, inside code or out: showing or quoting it
 * notifies nobody, with no Markdown to parse.
 */
export function flatten(text: string, max = INLINE_MAX): string {
  const line = text
    .replace(UNSAFE, (c) => (/\s/.test(c) ? " " : ""))
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(line.replace(AT_ENTITY, "\uFF20"));
  const cut = chars.length > max ? chars.slice(0, max - 1).join("") + "…" : chars.join("");

  return cut.replace(MENTION, "$1\uFF20");
}

/** Text by others for the user to read in full: as written, without the characters that hide text from people. */
export const visible = (text: string): string => text.replace(/\r\n?/g, "\n").replace(UNSAFE, (c) => (c === "\n" || c === "\t" ? c : ""));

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
