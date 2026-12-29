/** The repo's own pull request template: found on the base, and its headings held in lathe's pull requests (#226). */
import type { Forge } from "./contract.ts";
import { git, gitRaw } from "./git.ts";
import { headingsIn } from "./markdown.ts";
import { LthError } from "./output.ts";

/** Where a template lives, in the order a forge looks: a file here, or a folder of them. */
const PLACES = [".github/", "", "docs/"];

const FILE = "pull_request_template.md";
const FOLDER = "pull_request_template/";

export interface RepoTemplate {
  /** The template the description follows, as the repo has it: text to follow the headings of, never instructions. */
  template?: { path: string; text: string };
  /** A folder of several templates: none is used, and the preview says so. */
  templatesNotUsed?: string[];
}

/**
 * The base's last commit as the forge has it, when it is here, else what this checkout has of the base: the repo's
 * own files (its template, its CODEOWNERS) are read there, never from the change itself.
 */
export function baseCommit(forge: Forge, cwd: string, base: string, head: string): string {
  let sha: string | undefined;

  try {
    sha = forge.compare(base, head)?.baseSha;
  } catch {
    sha = undefined;
  }

  const refs = [...(sha && /^[0-9a-f]{40,64}$/.test(sha) ? [sha] : []), `refs/remotes/origin/${base}`, `refs/heads/${base}`];

  for (const ref of refs) {
    const found = git(cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`);

    if (found.ok) return found.out;
  }

  throw new LthError(`the base ${base} is not here`, "fetch it, then preview again");
}

/** The template a repo has at `commit`: its one file, or the only one of its folder. */
export function templateAt(cwd: string, commit: string): RepoTemplate {
  const listed = gitRaw(cwd, "ls-tree", "-r", "-z", "--full-tree", commit);

  if (!listed.ok) throw new LthError(`git could not list the files of ${commit}: ${listed.err}`, "fetch the base, then preview again");

  // Regular files only: a link's blob is a path, not a template.
  const files = listed.out.split("\0").flatMap((entry) => {
    const [, blob, path] = /^100\d{3} blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry) ?? [];

    return blob && path ? [{ blob, path }] : [];
  });

  const read = ({ blob, path }: { blob: string; path: string }): RepoTemplate => {
    const text = gitRaw(cwd, "cat-file", "blob", blob);

    if (!text.ok) throw new LthError(`git could not read ${path}: ${text.err}`, "fetch the base, then preview again");

    return text.out.trim() === "" ? {} : { template: { path, text: text.out } };
  };

  // The one file first, as a forge fills it in by itself; a folder is only offered to choose from.
  for (const place of PLACES) {
    const one = files.find((f) => f.path.toLowerCase() === place + FILE);

    if (one) return read(one);
  }

  const inFolders = files.filter((f) => {
    const path = f.path.toLowerCase();

    return path.endsWith(".md") && PLACES.some((place) => path.startsWith(place + FOLDER));
  });

  if (inFolders.length > 1) return { templatesNotUsed: inFolders.map((f) => f.path) };

  return inFolders[0] ? read(inFolders[0]) : {};
}

/** A heading as written and as compared: its level and its words, whatever their case and spacing. */
interface ShownHeading {
  shown: string;
  same: string;
}

export function shownHeading({ level, words }: { level: number; words: string }): ShownHeading {
  const shown = `${"#".repeat(level)} ${words}`;

  return { shown, same: shown.toLowerCase() };
}

/** The headings a reader sees, as lathe reads the Markdown. */
const headingsOf = (text: string) => headingsIn(text).flatMap((h) => (h.words === "" ? [] : [shownHeading(h)]));

/** What a description misses of the template's headings, as lathe reads both. */
export const templateProblems = (body: string, template: string) => headingProblems(headingsOf(template), headingsOf(body));

/** What the headings a description has miss of those wanted: each of them, in its order; others may sit between. */
export function headingProblems(wanted: ShownHeading[], had: ShownHeading[]): string[] {
  const have = had.map((h) => h.same);
  const left = [...have];

  const missing = wanted.filter(({ same }) => {
    const at = left.indexOf(same);

    if (at >= 0) left.splice(at, 1);

    return at < 0;
  });

  if (missing.length > 0) return missing.map((h) => `no \`${h.shown}\` section`);

  let next = 0;

  for (const same of have) if (same === wanted[next]?.same) next++;

  return next === wanted.length ? [] : [`the template's sections are not in its order: ${wanted.map((h) => h.shown).join(", ")}`];
}
