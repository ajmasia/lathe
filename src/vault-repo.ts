/**
 * A wiki kept in its repo (#341, ADR 0043): what lathe writes there are files of a branch, never of the base, and reach
 * the repo through a pull request, whose preview lists them. A task's note is one of them, written before its review.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { getValue, readRepoConfig } from "./config.ts";
import type { Forge } from "./contract.ts";
import { currentTask } from "./deliver-push.ts";
import { git, gitRaw } from "./git.ts";
import { guardedBases } from "./gitfacts.ts";
import { repoIdentity } from "./identity.ts";
import { act, done, fail, type Result } from "./output.ts";
import { readBody, scan } from "./publish.ts";
import type { TaskState } from "./task.ts";
import { findNote, insideProblem, newNote, noteText, type Place, REPO_WIKI, vault, within } from "./vault.ts";
import { keepBefore, linkAmong } from "./vault-index.ts";
import { SCHEMA } from "./vault-schema.ts";

/** What of the wiki git leaves out: Obsidian's own settings, and what lathe rebuilds from the entries (ADR 0045). */
const IGNORED = [".obsidian/", "/wiki/index.md", "/wiki/log.md"];

export const linked = (path: string) =>
  fail(`${path} is a link: lathe writes nothing through one`, "replace the link with the file or folder itself");

/** Whether the repo at `cwd` keeps its wiki in itself. */
export function wikiInRepo(cwd: string): boolean {
  const place = vault(cwd);

  return "project" in place && place.root !== undefined;
}

/** The refusal of a write to a wiki in the repo from anywhere but a branch of its own. */
export function offBranch(cwd: string, place: Place): Result | undefined {
  if (place.root === undefined) return undefined;

  const branch = git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out;
  const bases = guardedBases(cwd);

  if (branch !== "" && bases.length > 0 && !bases.includes(branch)) return undefined;

  return act(
    `the wiki is in the repo, and what goes in it goes through a pull request: nothing is written on ${branch || "a detached HEAD"}`,
    bases.length === 0 ? "set the base first: lth config set git.base <branch>" : "write it from a task's branch, before its review",
  );
}

/** Makes a wiki in the repo ready for a write: its schema, what git leaves out of it, and an index it had before; or why it cannot. */
export function prepareRepo(cwd: string, place: Place): Result | undefined {
  if (place.root === undefined) return undefined;

  return offBranch(cwd, place) ?? layOut(place.project, place.name);
}

/** Gives a wiki's folder what one in a repo has: its schema, what git leaves out, and the index and the log it had, as entries. */
export function layOut(project: string, name: string): Result | undefined {
  const schema = join(project, "AGENTS.md");
  const ignore = join(project, ".gitignore");
  const link = linkAmong([schema, ignore, join(project, "wiki"), join(project, "wiki", ".entries")]);

  if (link) return linked(link);

  mkdirSync(project, { recursive: true });

  if (!existsSync(schema)) writeFileSync(schema, SCHEMA, { flag: "wx" });

  const has = existsSync(ignore) ? readFileSync(ignore, "utf8") : "";
  const missing = IGNORED.filter((l) => !has.split(/\r?\n/).includes(l));

  if (missing.length > 0) writeFileSync(ignore, `${has}${has === "" || has.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`);

  keepBefore(project, name);

  return undefined;
}

/** Whether the task's base already holds this file: a note merged before is a source, never rewritten. */
function onBase(cwd: string, task: TaskState, path: string): boolean {
  return [`refs/remotes/origin/${task.base}`, `refs/heads/${task.base}`].some((ref) => git(cwd, "cat-file", "-e", `${ref}:${path}`).ok);
}

/** The retro a note already holds, up to its links, the last section lathe writes. */
function retroOf(note: string): string | undefined {
  const text = /^## Retro\n\n([\s\S]*)\n\n## Links$/m.exec(note)?.[1]?.trim();

  return text === "none" ? undefined : text;
}

/**
 * `lth vault note [<issue>] [--retro-file <f>]`: with the wiki in the repo, the task's note as a file of its branch,
 * through the scanner, before the review. Run again it is written again, its retro kept, until the base holds it.
 */
export function branchNote(cwd: string, home: string, opts: { issue?: string; retro?: string }): Result {
  const place = vault(cwd);

  if ("problem" in place) return fail(place.problem, "fix the setting with lth config set");

  if (!("project" in place)) return done({ skipped: "no vault set for this repo" });

  if (place.root === undefined)
    return act("the wiki is outside the repo: lth work close writes the task's note there", "nothing to do before the review");

  const { dir, task } = currentTask(cwd, opts.issue);

  if (git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD").out !== task.branch)
    return act(`the note of task ${task.issue} is a file of its branch, ${task.branch}, which is not checked out here`, "run it there");

  const refused = offBranch(cwd, place);

  if (refused) return refused;

  const { project, root } = place;
  const found = findNote(project, task.issue);
  const file = found ?? newNote(project, task);

  if (found && lstatSync(found).isSymbolicLink()) return linked(found);

  if (existsSync(project) && !within(project, file)) return fail(`${file} leads outside the wiki through a link`, "replace the link");

  if (found && onBase(cwd, task, relative(root, found)))
    return act(`the task's note is already in ${task.base} (${found}): a source is never rewritten`, "add what is new to a wiki page");

  const retro = opts.retro !== undefined ? readBody(opts.retro, "the retro") : found && retroOf(readFileSync(found, "utf8"));
  const text = noteText(dir, task, undefined, retro, true);
  const { findings, warning } = scan(text, cwd, home, "the task note");

  if (findings.length > 0)
    return fail(
      `the note would put ${findings.map((f) => `${f.kind} in ${f.where}`).join(", ")} in the repo`,
      "take it out of the work file or the retro, and write it again",
    );

  const unready = prepareRepo(cwd, place);

  if (unready) return unready;

  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);

  return done({
    note: file,
    source: basename(file, ".md"),
    status: found ? "updated" : "new",
    next: `write the pages it changes with lth vault wiki, then commit ${REPO_WIKI}/ on this branch, before the review`,
    ...(warning ? { warning } : {}),
  });
}

/** What a task moved to built still lacks in its branch, when its repo keeps the wiki: said, never refused. */
export function noteLeft(cwd: string, issue: string): { wiki?: string } {
  try {
    const place = vault(cwd);

    if (!("project" in place) || place.root === undefined || findNote(place.project, issue)) return {};

    return { wiki: `the wiki is in the repo and has no note of this task: lth vault note ${issue} in its branch, before the review` };
  } catch {
    return {};
  }
}

/** A file of the wiki a pull request carries, and the version of it the user sees. */
export interface WikiFile {
  file: string;
  change: "new" | "changed" | "removed";
  /** Its content's id at the pull request's head, so a later change of it is shown again. */
  blob: string;
}

/**
 * The wiki's files among those a pull request changes, for its preview: the user's OK on it covers them (ADR 0043).
 * Nothing when the repo keeps no wiki in itself.
 */
export function wikiFiles(cwd: string, files: string[], start: string, head: string): WikiFile[] | undefined {
  if (!wikiInRepo(cwd)) return undefined;

  const at = (commit: string, file: string) => gitRaw(cwd, "rev-parse", "--verify", "--quiet", `${commit}:${file}`).out.trim();

  return files
    .filter((f) => f.startsWith(`${REPO_WIKI}/`))
    .map((file) => {
      const blob = at(head, file);

      return { file, change: blob === "" ? "removed" : at(start, file) === "" ? "new" : "changed", blob };
    });
}

/** How a wiki file is named in what the user approved: its path and its content. */
export const wikiIds = (files: WikiFile[]) => files.map((f) => `${f.file}@${f.blob}`);

/** The preview's warning when the task's own note is not among what it carries. */
export function noNote(files: WikiFile[] | undefined, issue: string): string | undefined {
  const mine = files?.some(
    (f) => f.file.startsWith(`${REPO_WIKI}/raw/`) && f.file.split("/").some((part) => part.startsWith(`${issue} - `)),
  );

  return files === undefined || mine
    ? undefined
    : `WARNING: the wiki is in the repo, and this pull request does not carry the note of task ${issue} (lth vault note).`;
}

/** What the preview's reader is asked to show of the wiki. */
export const WIKI_ASK = "; and the wiki's files it carries (wiki), each new, changed or removed, as their OK covers them too";

/**
 * Why `lth config set vault.place` is not done yet: a folder inside the checkout, or a wiki that would go into a repo
 * others read, which the user confirms once they are told (`--public`). A forge that cannot say is taken as public.
 */
export function placeRefusal(
  cwd: string,
  value: string,
  told: boolean,
  forge: () => Pick<Forge, "visibility"> | undefined,
): Result | undefined {
  const inside = insideProblem(cwd, value);

  if (inside) return fail(inside, "lth config set vault.place repo, or a folder outside the repo");

  if (value !== "repo" || told || getValue(readRepoConfig(repoIdentity(cwd).id), "vault.place") === "repo") return undefined;

  const audience = forge()?.visibility() ?? "unknown";

  if (audience === "private") return undefined;

  return act(
    `${audience === "public" ? "this repo is public" : "lathe cannot tell who reads this repo, so it counts as public"}: anyone will read the wiki, its task notes with their decisions and evidence included`,
    "say so to the user and ask again; only on their yes: lth config set vault.place repo --public",
    { visibility: audience },
  );
}
