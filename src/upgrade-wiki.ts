/**
 * A project's wiki on its way to another place (#360, ADR 0050): the copy as it would be there, made in a folder of its own
 * so that nothing is written before the user's yes, and what of the old one that place still lacks.
 */
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { getValue, readUserConfig } from "./config.ts";
import { git, gitBytes, gitRaw } from "./git.ts";
import { LthError } from "./output.ts";
import { expand, REPO_WIKI, SHARED_FILE } from "./shared.ts";
import { within } from "./vault.ts";
import { linkTarget, notesIn, notesOf, type Targets, targets } from "./vault-links.ts";
import { layOut } from "./vault-repo.ts";

/** What is no part of a wiki, and stays out of a repo: Obsidian's settings and bin, a history of its own, a disk's leftovers. */
const LEFT_OUT = [".obsidian", ".trash", ".git", ".DS_Store"];

export interface WikiCopy {
  /** Each file by its path in the wiki's folder, with its bytes. */
  files: Map<string, Buffer>;
  /** What of the folder is no part of the wiki: a repo does not get it, and another folder gets it as it is. */
  leftOut: string[];
}

/** Every file under a folder, by its path in it; a link stops it, as what it leads to would be lost or be another's. */
function filesUnder(folder: string, skip: string[] = []): { files: string[]; leftOut: string[] } {
  const files: string[] = [];
  const leftOut: string[] = [];

  const walk = (at: string) => {
    for (const name of readdirSync(join(folder, at)).sort()) {
      const path = join(at, name);

      if (skip.includes(name)) {
        leftOut.push(path);
        continue;
      }

      const stat = lstatSync(join(folder, path));

      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) files.push(path);
      else
        throw new LthError(
          `${join(folder, path)} is a link or no plain file: lathe would not know what to move`,
          "replace it with the file itself, or take it out of the wiki, then run it again",
          3,
        );
    }
  };

  walk("");

  return { files, leftOut };
}

/** What a link's path is compared by, as Obsidian does: any case, in NFC. */
const keyOf = (path: string) => path.normalize("NFC").toLowerCase();

/** The paths of a wiki's files, with nothing read. */
export function pathsIn(project: string): string[] {
  const { files, leftOut } = filesUnder(project, LEFT_OUT);

  return [...files, ...leftOut].map((path) => path.split(sep).join("/"));
}

/**
 * The files the wiki's own `.gitignore` keeps out of git: private notes, say, which a repo must not get either. The index and
 * the log are none, as lathe keeps what they hold (ADR 0045).
 */
function ignoredIn(from: string, files: string[]): string[] {
  const input = Buffer.from(files.map((path) => `${path}\0`).join(""));
  const words = (out: Buffer) => out.toString("utf8").split("\0");
  const rebuilt = [join("wiki", "index.md"), join("wiki", "log.md"), ""];
  // The vault may be a repo of the user's, with its rules above the wiki; one that ignores the whole wiki says nothing of its files.
  const inVault =
    git(from, "rev-parse", "--is-inside-work-tree").out === "true" && !git(dirname(from), "check-ignore", "-q", "--", from).ok;
  const above = inVault ? words(gitBytes(from, input, "check-ignore", "-z", "--stdin").out) : [];

  return [...new Set([...above, ...ownRules()])].filter((path) => !rebuilt.includes(path));

  function ownRules(): string[] {
    if (!files.some((path) => basename(path) === ".gitignore")) return [];

    // A repo of its own to ask in: the wiki may have none, and the project's own rules are not the wiki's.
    const asked = mkdtempSync(join(tmpdir(), "lth-ignore-"));

    try {
      git(asked, "init", "-q", "--bare");

      const args = [
        "-c",
        "core.excludesFile=/dev/null",
        `--git-dir=${asked}`,
        `--work-tree=${from}`,
        "check-ignore",
        "--no-index",
        "-z",
        "--stdin",
      ];
      const r = gitBytes(from, input, ...args);

      // It answers with an error of its own only when it cannot say; that nothing is ignored is one with no words.
      if (!r.ok && r.err !== "")
        throw new LthError(`git cannot say what the wiki's .gitignore leaves out: ${r.err}`, "fix what git says, then run it again");

      return words(r.out);
    } finally {
      rmSync(asked, { recursive: true, force: true });
    }
  }
}

/** A note's text, or undefined for bytes that are no text and go as they are. */
function textOf(path: string, bytes: Buffer): string | undefined {
  if (!path.endsWith(".md")) return undefined;

  const text = bytes.toString("utf8");

  return Buffer.from(text).equals(bytes) ? text : undefined;
}

/**
 * The text with its links that name the wiki by its folder (`[[my-repo/wiki/page]]`) naming the page by its path in the
 * wiki: the folder is called otherwise in its new place, and they would lead nowhere.
 */
function relinked(text: string, folder: string, leads: (target: string) => boolean): string {
  return text.replace(/\[\[([^[\]\n]+)\]\]/g, (all, link: string) => {
    const target = linkTarget(link);

    return target.toLowerCase().startsWith(`${folder.toLowerCase()}/`) && leads(target)
      ? `[[${link.trimStart().slice(folder.length + 1)}]]`
      : all;
  });
}

const layersOf = (project: string): Targets[] =>
  (["wiki", "raw"] as const).map((layer) => targets(project, layer, notesIn(join(project, layer))));

/**
 * The wiki at `from` as it would be in a folder called `name`; in a repo, with what one there has: its schema, what git
 * leaves out, and the index and the log as entries (ADR 0045). With no wiki yet, only that.
 */
export function copyOf(from: string | undefined, name: string, inRepo: boolean): WikiCopy {
  const stage = mkdtempSync(join(tmpdir(), "lth-wiki-"));

  try {
    const { files, leftOut } = from === undefined ? { files: [], leftOut: [] } : filesUnder(from, LEFT_OUT);

    if (inRepo && from !== undefined)
      for (const path of ignoredIn(from, files)) {
        files.splice(files.indexOf(path), 1);
        leftOut.push(path);
      }

    const old = from === undefined ? name : basename(from);
    const paths = new Set(files.map((path) => keyOf(path.split(sep).join("/"))));

    // By where it leads, not by whether that is there: a page taken out since would make those that link to it look changed.
    const leads = (target: string) => {
      const rest = target.slice(old.length + 1);

      return /^(wiki|raw)\//i.test(rest) || paths.has(keyOf(rest));
    };

    for (const path of files) {
      const bytes = readFileSync(join(from!, path));
      const text = old === name ? undefined : textOf(path, bytes);

      mkdirSync(dirname(join(stage, path)), { recursive: true });
      writeFileSync(join(stage, path), text === undefined ? bytes : relinked(text, old, leads));
    }

    if (inRepo) {
      // A log with no index would be left behind, as the index is what says that a wiki came with both.
      if (existsSync(join(stage, "wiki", "log.md")) && !existsSync(join(stage, "wiki", "index.md")))
        writeFileSync(join(stage, "wiki", "index.md"), `# ${name} wiki\n`);

      const wrong = layOut(stage, name);

      if (wrong) throw new LthError(wrong.error ?? "the wiki cannot be laid out", wrong.hint ?? "see lth vault lint", 3);

      // Rebuilt from the entries wherever the wiki is read: git never holds them.
      for (const rebuilt of ["index.md", "log.md"]) rmSync(join(stage, "wiki", rebuilt), { force: true });
    }

    return {
      files: new Map(filesUnder(stage).files.map((path) => [path.split(sep).join("/"), readFileSync(join(stage, path))])),
      leftOut,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** What the user approves of a copy: every path with its content. */
export const digestOf = (files: Map<string, Buffer>): string =>
  JSON.stringify([...files].map(([path, bytes]) => [path, createHash("sha256").update(bytes).digest("hex")]));

/**
 * Writes the copy in a new folder: whole, checked against what was to be written, or not at all. A history of the wiki's own
 * and Obsidian's settings go as they are, with their modes, links and empty folders.
 */
export function writeCopy({ files, leftOut }: WikiCopy, from: string | undefined, to: string): void {
  const stage = mkdtempSync(join(dirname(to), ".lathe-wiki-"));

  try {
    for (const [path, bytes] of files) {
      mkdirSync(dirname(join(stage, path)), { recursive: true, mode: 0o700 });
      writeFileSync(join(stage, path), bytes, { mode: 0o600 });
    }

    const there = new Map(filesUnder(stage).files.map((path) => [path.split(sep).join("/"), readFileSync(join(stage, path))]));

    if (digestOf(new Map([...there].sort())) !== digestOf(new Map([...files].sort())))
      throw new LthError(
        `the copy in ${dirname(to)} is not what it was made from, so the wiki stays where it was`,
        "check the disk, then run it again",
      );

    // A socket of a running git's is nothing to copy.
    const kept = (path: string) => !lstatSync(path).isSocket();

    for (const path of from === undefined ? [] : leftOut)
      cpSync(join(from!, path), join(stage, path), { recursive: true, verbatimSymlinks: true, filter: kept });

    // Whole or not at all, and only over an empty folder: a copy cut short leaves the old wiki in use.
    renameSync(stage, to);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** The vault a wiki's folder is in: the one this machine's settings name, or the nearest folder above that Obsidian opened. */
function vaultAround(project: string): string | undefined {
  const own = getValue(readUserConfig(), "vault");

  if (typeof own === "string" && own !== "" && existsSync(expand(own)) && within(expand(own), project)) return expand(own);

  for (let at = dirname(project); at !== dirname(at); at = dirname(at)) if (existsSync(join(at, ".obsidian"))) return at;

  return undefined;
}

/** The links of a wiki that lead to another project of its vault, and would lead nowhere from `to`. */
export function linksOut(project: string, to: string | undefined): { file: string; link: string }[] {
  const vault = vaultAround(project);

  if (vault === undefined || (to !== undefined && within(vault, to))) return [];

  const layers = layersOf(project);
  const mine = new Set(filesUnder(project, LEFT_OUT).files.map((f) => keyOf(basename(f))));
  const others = new Map<string, true>();

  for (const path of readdirSync(vault, { recursive: true, encoding: "utf8" })) {
    if (path.split(sep).some((part) => part.startsWith(".")) || within(project, join(vault, path))) continue;

    const parts = path.split(sep);

    for (let i = 0; i < parts.length; i++) {
      const name = parts.slice(i).join("/").normalize("NFC").toLowerCase();

      others.set(name, true).set(name.replace(/\.md$/, ""), true);
    }
  }

  return [...layersFiles(project)].flatMap(([file, text]) =>
    [...text.matchAll(/\[\[([^[\]\n]+)\]\]/g)]
      .map((m) => linkTarget(m[1]!))
      .filter((target) => target !== "" && !layers.some((l) => notesOf(l, target).length > 0))
      .filter((target) => !mine.has(keyOf(target)) && others.has(keyOf(target)))
      .map((link) => ({ file, link })),
  );
}

const layersFiles = (project: string): [string, string][] =>
  (["wiki", "raw"] as const).flatMap((layer) =>
    notesIn(join(project, layer)).map((n): [string, string] => [relative(project, n.file), readFileSync(n.file, "utf8")]),
  );

/** Every file with the id git gives its content, in this repo's own format. */
export function idsOf(cwd: string, files: Map<string, Buffer>): Record<string, string> {
  const format = git(cwd, "rev-parse", "--show-object-format").out === "sha256" ? "sha256" : "sha1";
  const id = (bytes: Buffer) => createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

  return Object.fromEntries([...files].map(([path, bytes]) => [path, id(bytes)]));
}

/** Every text of the wiki these commits and those before them hold, as `path@id`. */
export function heldBy(cwd: string, refs: string[], only: string[] = []): Set<string> {
  const held = new Set<string>();

  if (refs.length === 0) return held;

  const log = gitRaw(
    cwd,
    ...["-c", "log.showRoot=true", "log", "--format=", "--raw", "-m", "-z", "--no-abbrev", "--no-renames", "--no-show-signature"],
    ...[...only, ...refs, "--", `:(top)${REPO_WIKI}`],
  );

  if (!log.ok) throw new LthError(`git cannot say what the wiki in the repo has held: ${log.err}`, "fix what git says, then run it again");

  const words = log.out.split("\0");

  for (let i = 0; i < words.length; i++) {
    const entry = /^\n*:[0-7]{6} [0-7]{6} [0-9a-f]+ ([0-9a-f]+) [A-Z]\d*$/.exec(words[i]!);

    if (entry) held.add(`${words[++i]!}@${entry[1]}`);
  }

  return held;
}

/** The texts of the wiki a commit has now, as `path@id`. */
export const wikiAt = (cwd: string, ref: string): string[] =>
  [
    ...gitRaw(cwd, "ls-tree", "-r", "-z", "--full-tree", ref, "--", `${REPO_WIKI}/`).out.matchAll(/[0-7]{6} blob ([0-9a-f]+)\t([^\0]+)\0/g),
  ].map((m) => `${m[2]}@${m[1]}`);

/**
 * The files of the copy that the repo never held as they are now: written in the old place since the wiki was copied. One
 * that the repo changed later is none, as its history has the text the old place still shows.
 */
export function missingFrom(cwd: string, files: Map<string, Buffer>, held: Set<string>): Map<string, Buffer> {
  const ids = idsOf(cwd, files);

  return new Map([...files].filter(([path]) => path !== SHARED_FILE && !held.has(`${REPO_WIKI}/${path}@${ids[path]}`)));
}

/** Whether a folder can take the wiki: not there yet, or empty. */
export const isFree = (folder: string) => !existsSync(folder) || (statSync(folder).isDirectory() && readdirSync(folder).length === 0);
