/**
 * A blocker written in an issue's body, `Blocked by #N` on a line of its own, where the tracker has no
 * way of its own to record it (GitHub without its dependencies API).
 */

const LINE = /^Blocked by #(\d+)[ \t]*$/gm;

/** The issues the body's lines name as blockers, once each, in order. */
export function blockedLines(body: string): string[] {
  return [...new Set([...body.matchAll(LINE)].map((m) => m[1]!))];
}

/** The body with the line for `blocker` added at its end, or every line for it taken away. */
export function withBlockedLine(body: string, blocker: string, remove: boolean): string {
  const has = blockedLines(body).includes(blocker);

  if (has === !remove) return body;

  // Whatever the body's line endings: GitHub's web editor writes CRLF.
  if (remove)
    return body
      .replace(new RegExp(`^Blocked by #${blocker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*\\r?(?:\n|$)`, "gm"), "")
      .trimEnd();

  return `${body.trimEnd()}\n\nBlocked by #${blocker}`;
}
