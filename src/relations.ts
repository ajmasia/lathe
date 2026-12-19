import { LthError } from "./output.ts";

/**
 * A blocker written in an issue's body, `Blocked by #N` on a line of its own, where the tracker has no
 * way of its own to record it (GitHub without its dependencies API).
 */

const LINE = /^Blocked by #([1-9]\d*)[ \t]*$/gm;

/** The most lines read from one body: each costs a request, and the body may be anyone's. */
const MOST = 50;

/** The issues the body's lines name as blockers, once each, in order. */
export function blockedLines(body: string): string[] {
  return [...new Set([...body.matchAll(LINE)].map((m) => m[1]!))];
}

/** The ones whose state a read looks up: at most MOST, since each costs a request; editing the lines sees them all. */
export const linesToRead = (body: string) => blockedLines(body).slice(0, MOST);

/** The body with the line for `blocker` added at its end, or every line for it taken away. */
export function withBlockedLine(body: string, blocker: string, remove: boolean): string {
  // Only an issue number goes in the line: anything else would write text the preview never showed.
  if (!/^[1-9]\d*$/.test(blocker))
    throw new LthError(`not an issue number: ${JSON.stringify(blocker)}`, "give the blocker's number, as in --by 8", 3);

  const has = blockedLines(body).includes(blocker);

  if (has === !remove) return body;

  // Whatever the body's line endings: GitHub's web editor writes CRLF.
  if (remove)
    return body
      .replace(new RegExp(`^Blocked by #${blocker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*\\r?(?:\n|$)`, "gm"), "")
      .trimEnd();

  return `${body.trimEnd()}\n\nBlocked by #${blocker}`;
}
