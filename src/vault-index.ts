/**
 * The index and the log of a wiki kept in its repo (#341, ADR 0045): rebuilt by lathe from one file per write, never
 * committed. Two branches that each write a page add a file each, so git merges them with nothing to resolve.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/** The folder in `wiki/` with a file per write, hidden so neither Obsidian nor the lint takes one for a page. */
export const ENTRIES = ".entries";

/** The index and the log of a wiki that had them before its entries: what the rebuild starts from. */
const BEFORE = { index: "0-index.md", log: "0-log.md" } as const;

const LOG_HEAD = "# Log\n\nWhat entered the wiki and where it came from, newest last.\n\n";

/**
 * How a rebuilt index or log ends: git leaves both out, so a branch switched to finds the ones of the branch before, and
 * this tells them from those of a wiki brought from outside. It says it to whoever would edit them, too.
 */
const REBUILT = "<!-- Rebuilt by lathe from .entries/: a change here is lost. -->";

/** The text of an index or a log without the mark of one lathe rebuilt, for a wiki copied out of its repo. */
export const unmarked = (text: string) => text.replace(`\n${REBUILT}\n`, "");

/**
 * The first of these paths that is a link, if one is: a write through it would land wherever it points, outside the
 * wiki's folder, and the preview would not show that file.
 */
export function linkAmong(paths: string[]): string | undefined {
  return paths.find((p) => {
    try {
      return lstatSync(p).isSymbolicLink();
    } catch {
      return false;
    }
  });
}

/** The index with the page's line set: replaced where the page has one, added at the end otherwise. */
export function indexWith(index: string, name: string, page: string, summary: string): string {
  const line = `- [[${page}]] — ${summary}`;
  const text = index === "" ? `# ${name} wiki\n\nOne line per page: \`- [[page]] — what it answers\`.\n\n` : index;
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.startsWith(`- [[${page}]] `));

  if (at >= 0) {
    lines[at] = line;

    return lines.join("\n");
  }

  return `${text.trimEnd()}\n${line}\n`;
}

/** The log with one more line at its end. */
export function logWith(log: string, line: string): string {
  const text = log === "" ? LOG_HEAD : log;

  return `${text}${text.endsWith("\n") ? "" : "\n"}${line}\n`;
}

/** The text of a file of its own, nothing for one that is not there or is a link: a branch's link could name any file. */
function own(file: string): string {
  try {
    return lstatSync(file).isFile() ? readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
}

/** The files a rebuild reads and writes, for the check that none is a link. */
export const wikiPaths = (project: string) => {
  const wiki = join(project, "wiki");

  return [wiki, join(wiki, "index.md"), join(wiki, "log.md"), join(wiki, ENTRIES)];
};

/** Records one write of a page: its index line and its log line, in a file no other branch writes. */
export function addEntry(project: string, page: string, summary: string, logLine: string): string {
  const text = `- [[${page}]] — ${summary}\n${logLine}\n`;
  const at = new Date().toISOString().replace(/[:.]/g, "");
  const name = `${at}-${page}-${createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8)}.md`;
  const file = join(project, "wiki", ENTRIES, name);

  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text, { flag: "wx" });

  return file;
}

const isRebuilt = (text: string) => text.endsWith(`\n${REBUILT}\n`);

/** The entry files of a wiki, oldest first, without the copies of what it had before them. */
function entriesOf(project: string): string[] {
  const folder = join(project, "wiki", ENTRIES);

  if (!existsSync(folder)) return [];

  return readdirSync(folder)
    .filter((f) => f.endsWith(".md") && !(Object.values(BEFORE) as string[]).includes(f))
    .sort()
    .map((f) => join(folder, f));
}

const isLogLine = (line: string) => /^- \d{4}-\d\d-\d\d · /.test(line);

/** The index and the log as the entries give them, over the ones the wiki had before; empty with neither. */
function fromEntries(project: string, name: string): { index: string; log: string } {
  const folder = join(project, "wiki", ENTRIES);
  let index = own(join(folder, BEFORE.index));
  let log = own(join(folder, BEFORE.log));

  for (const line of entriesOf(project).flatMap((f) => own(f).split(/\r?\n/))) {
    const listed = /^- \[\[([^[\]]+)\]\] — (.*)$/.exec(line);

    if (listed) index = indexWith(index, name, listed[1]!, listed[2]!);
    else if (isLogLine(line)) log = logWith(log, line);
  }

  return { index, log };
}

/** The pages an index lists. */
const listedIn = (index: string) => [...index.matchAll(/^- \[\[([^[\]]+)\]\] /gm)].map((m) => m[1]!);

/**
 * Whether the index on disk came with a wiki copied into the repo, so it says more than the entries do. One lathe did not
 * rebuild did; and so did one that lists a page which is on disk and in no entry. What another branch of this checkout
 * leaves behind lists only pages that git took away with it.
 */
function broughtIn(project: string, name: string): boolean {
  const index = own(join(project, "wiki", "index.md"));

  if (index === "") return false;

  if (!isRebuilt(index)) return true;

  const known = new Set(listedIn(fromEntries(project, name).index));

  return listedIn(index).some((page) => !known.has(page) && existsSync(join(project, "wiki", `${page}.md`)));
}

/** Writes the index and the log the entries give, where they are not that already, and removes one they give nothing for. */
function write(project: string, name: string): void {
  const given = fromEntries(project, name);

  for (const layer of ["index", "log"] as const) {
    const path = join(project, "wiki", `${layer}.md`);
    const now = own(path);
    const marked = `${given[layer]}\n${REBUILT}\n`;

    if (given[layer] === "") {
      // Rebuilt on another branch of this checkout, which git leaves on disk: not this one's.
      if (isRebuilt(now)) rmSync(path);
    } else if (now !== marked) writeFileSync(path, marked);
  }
}

/**
 * Keeps the index and the log of a wiki copied into the repo, before a write: git leaves both out, so without this copy
 * the next clone would lose what they hold. The entries they already count go, so that nothing is said twice.
 */
export function keepBefore(project: string, name: string): void {
  if (linkAmong(wikiPaths(project)) || !broughtIn(project, name)) return;

  const folder = join(project, "wiki", ENTRIES);
  const log = unmarked(own(join(project, "wiki", "log.md")));
  const counted = new Set(log.split(/\r?\n/));

  for (const file of entriesOf(project)) {
    const lines = own(file).split(/\r?\n/).filter(isLogLine);

    if (lines.length > 0 && lines.every((l) => counted.has(l))) rmSync(file);
  }

  mkdirSync(folder, { recursive: true });

  for (const [layer, file] of Object.entries(BEFORE)) {
    const text = layer === "log" ? log : unmarked(own(join(project, "wiki", "index.md")));

    // Removed first: a branch's link there would have the text written wherever it points.
    rmSync(join(folder, file), { force: true });

    if (text !== "") writeFileSync(join(folder, file), text, { flag: "wx" });
  }

  write(project, name);
}

/**
 * Writes `index.md` and `log.md` from the entries, oldest first. Those of a wiki just copied into the repo stay as they
 * are until its first write keeps them, as a read changes nothing git follows. Through a link nothing is written.
 */
export function rebuildIndex(project: string, name: string): void {
  if (linkAmong(wikiPaths(project)) || broughtIn(project, name)) return;

  write(project, name);
}

/** What a wiki outside a repo is called in its index: its folder's name. */
export const outsideName = (project: string) => basename(project);
