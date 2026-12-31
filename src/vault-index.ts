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

/** Removes the index and the log lathe rebuilt on another branch of this checkout: with no entries here, they are not this one's. */
function dropLeftover(project: string): void {
  for (const layer of Object.keys(BEFORE)) {
    const file = join(project, "wiki", `${layer}.md`);

    if (own(file).endsWith(`\n${REBUILT}\n`)) rmSync(file);
  }
}

/**
 * Keeps the index and the log of a wiki brought here from outside, before its first entry: they are left out of git, so
 * without this copy the next clone would lose what they hold.
 */
export function keepBefore(project: string): void {
  const folder = join(project, "wiki", ENTRIES);

  if (existsSync(folder)) return;

  dropLeftover(project);

  for (const [layer, name] of Object.entries(BEFORE)) {
    const text = own(join(project, "wiki", `${layer}.md`));

    if (text === "") continue;

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, name), text, { flag: "wx" });
  }
}

/**
 * Writes `index.md` and `log.md` from the entries, oldest first, where they are not that already. With no entry there is
 * nothing to rebuild from: what another branch left is removed, and an index brought from outside stays. Through a link
 * nothing is written.
 */
export function rebuildIndex(project: string, name: string): void {
  const folder = join(project, "wiki", ENTRIES);

  if (linkAmong(wikiPaths(project))) return;

  if (!existsSync(folder)) return dropLeftover(project);

  let index = own(join(folder, BEFORE.index));
  let log = own(join(folder, BEFORE.log));

  const entries = readdirSync(folder)
    .filter((f) => f.endsWith(".md") && !(Object.values(BEFORE) as string[]).includes(f))
    .sort();

  for (const line of entries.flatMap((f) => own(join(folder, f)).split(/\r?\n/))) {
    const listed = /^- \[\[([^[\]]+)\]\] — (.*)$/.exec(line);

    if (listed) index = indexWith(index, name, listed[1]!, listed[2]!);
    else if (/^- \d{4}-\d\d-\d\d · /.test(line)) log = logWith(log, line);
  }

  for (const [file, text] of [
    ["index.md", index],
    ["log.md", log],
  ] as const) {
    const path = join(project, "wiki", file);

    const marked = `${text}\n${REBUILT}\n`;

    if (text !== "" && own(path) !== marked) writeFileSync(path, marked);
  }
}

/** What a wiki outside a repo is called in its index: its folder's name. */
export const outsideName = (project: string) => basename(project);
