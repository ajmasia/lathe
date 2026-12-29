import { matchesGlob } from "node:path";
import { adapterFor } from "./agent/index.ts";
import { isDoc } from "./docs.ts";
import { getValue, readRepoConfig } from "./config.ts";
import { git, gitRaw } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { headingsIn, hiddenFrom, maybeInComment, outsideFences, visibleLines } from "./markdown.ts";
import { LthError } from "./output.ts";

/** A change's risk, from its files alone: the tier, why, and the files grouped by area. */
export interface Risk {
  tier: 0 | 1 | 2;
  why: string;
  areas: { area: string; files: string[] }[];
}

/** The area of the files at the top of the repo, listed together. */
export const ROOT_AREA = "(root)";

/**
 * A file's area, never the file itself: `(root)` for one at the top, its folder for one directly in a
 * folder (src/cli.ts under src), else the first two levels of its path (src/agent).
 */
const areaOf = (file: string) => {
  const parts = file.split("/");

  if (parts.length === 1) return ROOT_AREA;

  return parts.slice(0, Math.min(2, parts.length - 1)).join("/");
};

/** Globs given as one text: split at commas and lines, but not inside a brace list like {a,b}. */
export function splitGlobs(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";

  for (const c of text) {
    if (c === "{") depth++;
    else if (c === "}") depth = Math.max(0, depth - 1);

    if ((c === "," && depth === 0) || c === "\n") {
      out.push(current);
      current = "";
    } else current += c;
  }

  return [...out, current];
}

/** A setting that is globs: a list of them, or one per line or comma; none for anything else. */
export function globsOf(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? splitGlobs(raw) : [];

  return list.map((g) => String(g).trim()).filter(Boolean);
}

/** The repo's sensitive paths, `risk.tier2`: a list of globs, or one glob per line or comma. */
export function sensitiveOf(cwd: string): string[] {
  return globsOf(getValue(readRepoConfig(repoIdentity(cwd).id), "risk.tier2"));
}

/** A setting's globs when the task started and now, when they differ. */
export type GlobsChanged = { atStart: string[]; now: string[] };

/**
 * The globs of a setting a task is held to (#137): those set when it started and those set now, the stricter
 * union of both; and both, when they differ. A task started before lathe kept them is held to the current ones.
 */
export function heldGlobs(atStart: string[] | undefined, now: string[]): { globs: string[]; changed?: GlobsChanged } {
  if (!atStart) return { globs: now };

  const globs = [...new Set([...atStart, ...now])];
  const same = atStart.length === now.length && atStart.every((g) => now.includes(g));

  return same ? { globs } : { globs, changed: { atStart, now } };
}

/** The sensitive paths a task is held to. */
export const heldTier2 = (task: { tier2?: string[] }, cwd: string) => heldGlobs(task.tier2, sensitiveOf(cwd));

/**
 * The files the branch changes against the pull request's base (where it left it), as the pull request
 * will show them. A base not fetched here (one the forge named) falls back to the next one given: the
 * branch the task started from. A rename counts as both its names, so moving a file out of a sensitive path shows.
 */
export function changedFiles(cwd: string, ...bases: string[]): string[] {
  return changedFilesAt(cwd, "HEAD", ...bases);
}

/** The same for the change `head` carries, whatever is checked out here. */
export function changedFilesAt(cwd: string, head: string, ...bases: string[]): string[] {
  const from = bases.flatMap((b) => [`origin/${b}`, b]).find((b) => git(cwd, "rev-parse", "--verify", "--quiet", b).ok);

  if (!from) throw new LthError(`the base ${bases[0]} is not here`, "fetch it, then preview again");

  return changedFilesFrom(cwd, from, head);
}

/** The files the branch (or `head`) changes since where it left `from`, taken as given: a commit's full id, which no ref stands in for. */
export function changedFilesFrom(cwd: string, from: string, head = "HEAD"): string[] {
  const point = git(cwd, "merge-base", head, from);

  // No common commit (a shallow clone, unrelated histories): the list would be empty and say nothing.
  if (!point.ok || point.out === "")
    throw new LthError(`the branch and ${from} share no commit here`, "fetch more history (git fetch --unshallow), then preview again");

  // -z: names as they are, quotes and backslashes included, not C-quoted.
  // A submodule bump too, whatever the checkout's settings say (C15-1).
  return gitRaw(cwd, "diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=none", `${point.out}..${head}`)
    .out.split("\0")
    .filter(Boolean);
}

/**
 * Whether `file` matches the glob, hidden files included: node's matchesGlob skips them under `*` and `**`,
 * so the file is also tried with the leading dots of its parts dropped. It can only add a match, never lose
 * one, and a sensitive path left out would lose its security lens.
 */
export const globMatch = (file: string, glob: string) => matchesGlob(file, glob) || matchesGlob(file.replace(/(^|\/)\.+/g, "$1"), glob);

/**
 * Never documentation, whatever their extension, in any repo: the instructions every agent reads, and CI's
 * configuration. The agent's own instruction files come from its adapter (ADR 0009).
 */
const NEVER_DOCS = ["**/AGENTS.md", "**/AGENTS.override.md", ".github/**"];

/**
 * Tier 0 when only documentation changes, 2 when a file matches the repo's `risk.tier2`, else 1. Agent
 * instructions (`instructions`, the adapter's own files by default) and CI configuration are never documentation.
 */
export function riskOf(files: string[], sensitive: string[], instructions: string[] = adapterFor().instructionFiles): Risk {
  // Whatever their case: a case-insensitive filesystem reads claude.md as CLAUDE.md (S16-1).
  const doc = (f: string) => isDoc(f) && ![...NEVER_DOCS, ...instructions].some((g) => globMatch(f.toLowerCase(), g.toLowerCase()));
  const hits = files.filter((f) => sensitive.some((g) => globMatch(f, g)));
  const areas = new Map<string, string[]>();

  for (const f of files) areas.set(areaOf(f), [...(areas.get(areaOf(f)) ?? []), f]);

  const grouped = [...areas].map(([area, list]) => ({ area, files: list }));

  if (hits.length > 0) return { tier: 2, why: `sensitive paths (risk.tier2): ${hits.join(", ")}`, areas: grouped };

  if (files.length > 0 && files.every(doc)) return { tier: 0, why: "documentation only", areas: grouped };

  return { tier: 1, why: "code changes", areas: grouped };
}

/** At most this many files named per area, and areas listed: a forge caps a description's length. */
const FILES_PER_AREA = 10;
const AREAS = 40;
const MAX_CHARS = 20_000;

/** lth's part of the Risk section; a large change is summed up past the caps. */
export function riskText(risk: Risk): string {
  const more = (n: number, what: string) => (n > 0 ? ` and ${n} more ${what}` : "");
  const lines = risk.areas.slice(0, AREAS).map(
    ({ area, files }) =>
      `- \`${area}\`: ${files
        .slice(0, FILES_PER_AREA)
        .map((f) => `\`${f}\``)
        .join(", ")}${more(files.length - FILES_PER_AREA, "files")}`,
  );
  // Lines go in only while the text stays well under a forge's limit, long paths included.
  let size = 0;
  const fits = lines.findIndex((l) => (size += l.length + 1) > MAX_CHARS);
  const shown = fits < 0 ? lines.length : fits;
  const rest = risk.areas.slice(shown);

  lines.length = shown;

  if (rest.length > 0) lines.push(`- ${rest.length} more areas, ${rest.reduce((n, a) => n + a.files.length, 0)} files`);

  return [`**Tier ${risk.tier}**: ${risk.why.length > 500 ? risk.why.slice(0, 499) + "…" : risk.why}.`, "", ...lines].join("\n");
}

/** The first line `riskText` writes, and its list's lines. */
const TIER_LINE = /^\*\*Tier [0-2]\*\*: (?:sensitive paths \(risk\.tier2\): .+|documentation only|code changes)\.$/;
const AREA_LINE = /^- (?:`.+`: `.+|\d+ more areas, \d+ files)$/;

/** A Risk section's lines without what `riskText` wrote there before; the author's own stay. */
function withoutRiskText(lines: string[], outside: boolean[]): string[] {
  const kept: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    if (!outside[i] || !TIER_LINE.test(lines[i]!)) {
      kept.push(lines[i]!);
      continue;
    }

    let next = i + 1;

    while (lines[next] === "") next++;

    while (AREA_LINE.test(lines[next] ?? "")) next++;

    while (lines[next] === "") next++;

    i = next - 1;
  }

  return kept;
}

/**
 * The body with lth's Risk part: under the author's own Risk section when there is one, else as a new section at
 * the end, never inside an HTML comment. A part lth wrote there before is replaced, so a description read back from
 * the forge takes the new one.
 */
export function withRisk(body: string, text: string): string {
  // A forge's web editor saves CRLF line ends.
  const full = body.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  // Past a comment never closed nothing shows: what lth writes goes before it (#248).
  const cut = hiddenFrom(full);
  const lines = full.split("\n").slice(0, cut);
  const rest = cut === undefined ? "" : `\n${full.split("\n").slice(cut).join("\n")}\n`;
  // Only the headings a reader sees count: one in a comment or a fenced sample is not the author's section.
  const headings = headingsIn(lines.join("\n")).filter((h) => h.level <= 2);
  const endOf = (i: number) => headings[i + 1]?.start ?? lines.length;
  const at = headings.findIndex((h, i) => h.level === 2 && h.words.toLowerCase() === "risk" && !maybeInComment(lines, endOf(i)));

  if (at < 0) return `${lines.join("\n").replace(/\s+$/, "")}\n\n## Risk\n\n${text}\n${rest}`.replace(/^\n+/, "");

  const start = headings[at]!.end;
  // The author's section runs to the next heading of the same level or above.
  const end = endOf(at);
  const mine = withoutRiskText(lines.slice(start, end), outsideFences(visibleLines(lines.join("\n"))).slice(start, end))
    .join("\n")
    .replace(/\s+$/, "");

  return (
    [
      ...lines.slice(0, start),
      mine.replace(/^\n+/, "") ? `${mine}\n\n${text}` : `\n${text}`,
      ...(end < lines.length ? ["", lines.slice(end).join("\n").replace(/\s+$/, "")] : []),
    ].join("\n") +
    "\n" +
    rest
  );
}
