/** The `## Handover` comment (ADR 0047): written from a task's work file, and read back on the machine that takes it up. */
import { createHash } from "node:crypto";
import type { Queued } from "./decisions.ts";
import { ELSEWHERE, headingLines, section, type TaskState } from "./task.ts";

export interface Handover {
  branch: string;
  commit: string;
  base: string;
  state: string;
  /** As `- [x]` or `- [ ]` lines, marked as the machine that handed over had them. */
  criteria: string[];
  evidence: string;
  decisions: string;
  next: string;
}

const NONE = "None recorded.";

const FENCE = /^\s*(`{3,}|~{3,})/;

export const isHandover = (c: { body: string }): boolean => /^##\s+handover\s*$/i.test(c.body.trimStart().split(/\r?\n/, 1)[0]!);

export const isCriterion = (line: string): boolean => /^\s*[-*]\s+\[[ xX]\]\s/.test(line);

/**
 * A part's text kept inside its part: its own headings go below the ones that separate the parts, here and in the work
 * file, and a fence left open is closed. Done on writing and on reading, as anyone may have written what is read.
 */
export function contained(text: string): string {
  let open: string | undefined;

  const lines = text.split(/\r?\n/).map((line) => {
    const fence = FENCE.exec(line)?.[1];

    if (fence !== undefined) open = open === undefined ? fence : undefined;

    return open === undefined && fence === undefined ? line.replace(/^#{1,3}(?=\s)/, "####") : line;
  });

  return [...lines, ...(open === undefined ? [] : [open])].join("\n").trim();
}

/** A handover's published text, to know it again: a tracker may trim it or change its line ends. */
export const sealText = (text: string) => createHash("sha256").update(text.replace(/\r\n?/g, "\n").trim(), "utf8").digest("hex");

export function handoverText(h: Handover): string {
  const part = (title: string, text: string) => [`### ${title}`, "", contained(text) || NONE, ""];

  return [
    "## Handover",
    "",
    `- Branch: \`${h.branch}\``,
    `- Commit: \`${h.commit}\``,
    `- Base: \`${h.base}\``,
    `- State: \`${h.state}\``,
    "",
    ...part("Criteria", h.criteria.join("\n")),
    ...part("Evidence", h.evidence),
    ...part("Decisions", h.decisions),
    ...part("Next step", h.next),
  ].join("\n");
}

/** The handover in a comment, or undefined when it lacks what taking it up needs. */
export function readHandover(body: string): Handover | undefined {
  const parts = new Map<string, string[]>([["", []]]);
  let into = parts.get("")!;
  let fenced = false;

  for (const line of body.trim().split(/\r?\n/)) {
    if (FENCE.test(line)) fenced = !fenced;

    const title = fenced ? undefined : /^###\s+(.*)$/.exec(line)?.[1]?.trim().toLowerCase();

    if (title === undefined) into.push(line);
    else parts.set(title, (into = []));
  }

  const field = (name: string) => {
    for (const line of parts.get("")!) {
      const found = new RegExp(`^[-*]\\s+${name}:\\s+\`?([^\\s\`]+)\`?\\s*$`, "i").exec(line);

      if (found) return found[1];
    }

    return undefined;
  };

  const part = (title: string) => {
    const text = contained((parts.get(title) ?? []).join("\n"));

    return text === NONE ? "" : text;
  };

  const [branch, commit, base, state] = ["Branch", "Commit", "Base", "State"].map(field);

  if (!branch || !base || !state || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit ?? "")) return undefined;

  return {
    branch,
    commit: commit!,
    base,
    state,
    criteria: part("criteria").split("\n").filter(isCriterion),
    evidence: part("evidence"),
    decisions: part("decisions"),
    next: part("next step"),
  };
}

const quote = (text: string) =>
  text
    .split("\n")
    .map((l) => `> ${l}`.trimEnd())
    .join("\n");

/** What the other machine says it showed, quoted: no line of it is a heading, a criterion or a decision of the work file. */
export const elsewhereText = (h: Handover, author: string): string =>
  [
    `Handed over by ${author} at ${h.commit}. Nothing here was checked on this machine: the suite, the review and the judge run again.`,
    "",
    quote([...h.criteria, "", h.evidence || NONE].join("\n")),
  ].join("\n");

/** The work file with a section's text replaced, or added before `## Next` (at the end without one). */
export function withSection(work: string, name: string, text: string): string {
  const lines = work.split("\n");
  const heading = headingLines(lines);
  const find = (title: string) => lines.findIndex((l, i) => heading[i] && l.trim().toLowerCase() === `## ${title}`.toLowerCase());
  const at = find(name);
  const body = [`## ${name}`, "", ...(text === "" ? [] : [text, ""])];

  if (at < 0) {
    const next = find("Next");
    const where = next < 0 ? lines.length : next;

    return [...lines.slice(0, where), ...(next < 0 ? [""] : []), ...body, ...lines.slice(where)].join("\n");
  }

  const end = heading.findIndex((h, i) => i > at && h);

  return [...lines.slice(0, at), ...body, ...(end < 0 ? [] : lines.slice(end))].join("\n");
}

type Doubt = Pick<Queued, "doubt" | "proposal">;

const said = (q: Doubt) => `${q.doubt} — Proposal: ${q.proposal}`;

export const queuedLine = (q: Doubt): string => `- [queue] ${said(q)}`;

/** A queued decision the user answered, on one line with the whole answer: the machine that queued it reads it back. */
export const answeredLine = (q: Doubt & { answer?: string }): string =>
  `- [answered] ${said(q)} — Answer: ${(q.answer ?? "the proposal, accepted").replace(/\s*\n\s*/g, " / ")}`;

/** The answer a handover's decisions give to a doubt, unless they also leave it open. */
export function answerIn(decisions: string, q: Doubt): string | undefined {
  const lines = decisions.split("\n");
  const start = `- [answered] ${said(q)} — Answer: `;

  return lines.includes(queuedLine(q)) ? undefined : lines.find((l) => l.startsWith(start))?.slice(start.length);
}

/**
 * The task's part of a handover, from its work file. Its doubts go as lathe's record has them: an `[answered]` line the
 * work file gives to one the record holds is replaced by the record's.
 */
export function handoverOf(
  task: TaskState,
  work: string,
  commit: string,
  recorded: { gone: string[]; answered: string[] },
  next: string,
): Handover {
  const before = section(work, ELSEWHERE);
  const doubtOf = (line: string) => line.replace(/^\s*[-*]?\s*\[\w+\]\s*/, "").split(" — Answer: ")[0]!;
  const known = new Set([...recorded.gone, ...recorded.answered].map(doubtOf));
  const own = section(work, "Decisions")
    .split("\n")
    .filter((l) => !(/^\s*[-*]?\s*\[answered\]/i.test(l) && known.has(doubtOf(l))));

  return {
    branch: task.branch,
    commit,
    base: task.base,
    state: task.state,
    criteria: section(work, "Criteria").split("\n").filter(isCriterion),
    evidence: [section(work, "Evidence"), ...(before ? [`Brought by an earlier handover:\n\n${quote(before)}`] : [])]
      .filter(Boolean)
      .join("\n\n"),
    decisions: [own.join("\n"), ...recorded.gone, ...recorded.answered].filter(Boolean).join("\n"),
    next: section(work, "Next") || next,
  };
}
