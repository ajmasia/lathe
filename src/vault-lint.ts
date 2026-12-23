/**
 * The project wiki's health check (#153), reading only: pages with no source, pages and index lines that do not
 * match, and links that lead nowhere; sources no page links are listed apart. What needs reading the pages
 * (contradictions, stale claims) is the lint skill's.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { act, done, fail, type Result } from "./output.ts";
import { linkAmong, projectOf } from "./vault-wiki.ts";

interface Note {
  /** Its path inside `wiki/` or `raw/`, without `.md`. */
  name: string;
  file: string;
}

/** What Obsidian compares a link by: any case, in NFC. */
const key = (name: string) => name.normalize("NFC").toLowerCase();

/** The notes under a folder, by name; none in a hidden folder (`.trash`), and none that a link takes outside it. */
function notesIn(folder: string): Note[] {
  if (!existsSync(folder)) return [];

  const root = realpathSync(folder);

  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".md") && !path.split(sep).some((part) => part.startsWith(".")))
    .filter((path) => {
      // A link may lead nowhere: it is no note then.
      if (!existsSync(join(folder, path)) || !statSync(join(folder, path)).isFile()) return false;

      const rel = relative(root, realpathSync(join(folder, path)));

      return !rel.startsWith("..") && !isAbsolute(rel);
    })
    .map((path) => ({ name: path.split(sep).join("/").slice(0, -".md".length), file: join(folder, path) }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** The notes each link target leads to: a note's name, or its path from any folder up to the vault's. */
function targets(project: string, layer: "wiki" | "raw", notes: Note[]): Map<string, Note[]> {
  const byTarget = new Map<string, Note[]>();

  for (const note of notes) {
    const parts = [basename(project), layer, ...note.name.split("/")];

    for (let i = 0; i < parts.length; i++) {
      const target = key(parts.slice(i).join("/"));

      byTarget.set(target, [...(byTarget.get(target) ?? []), note]);
    }
  }

  return byTarget;
}

/** A page's lines outside its fenced code blocks. */
function prose(text: string): string[] {
  let fence = "";

  return text.split(/\r?\n/).filter((line) => {
    const mark = /^\s*(`{3,}(?=[^`]*$)|~{3,})(.*)$/.exec(line);

    if (fence === "") {
      fence = mark?.[1] ?? "";

      return !mark;
    }

    // Closed by the same mark, at least as long, alone on its line.
    if (mark && mark[1]!.startsWith(fence) && mark[2]!.trim() === "") fence = "";

    return false;
  });
}

/**
 * The notes a line links, as `[[target]]` names them: without its alias, heading or `.md`. A link in inline code is
 * none, and a link to a heading of the same page leads to no other. Whichever starts first wins, so a backtick in a
 * note's name opens no code.
 */
const linksOf = (line: string): string[] =>
  [...line.matchAll(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|\[\[([^[\]]+)\]\]/g)]
    .map((m) => (m[2] ?? "").split(/\\?\||#/)[0]!.trim())
    .map((target) => target.replace(/\.md$/i, ""))
    .filter((target) => target !== "");

const INDEX_LINE = /^\s*[-*] \[\[/;

/**
 * `lth vault lint`: the wiki's mechanical problems, exit 3 when it finds any. `log.md` is history, never rewritten, so
 * its links are not checked; `raw/` keeps every closed task's note, so one no page links is no problem.
 */
export function lintVault(cwd: string): Result {
  const project = projectOf(cwd);

  if (typeof project !== "string") return project;

  const wiki = join(project, "wiki");
  const index = join(wiki, "index.md");
  const link = linkAmong([wiki, index]);

  if (link) return fail(`${link} is a link: lathe keeps no wiki through one`, "replace the link with the file or folder itself");

  const files = notesIn(wiki);
  const pages = files.filter((f) => f.name !== "index" && f.name !== "log");
  const sources = notesIn(join(project, "raw"));
  const toWiki = targets(project, "wiki", files);
  const toRaw = targets(project, "raw", sources);
  const indexLines = existsSync(index) ? prose(readFileSync(index, "utf8")) : [];

  const listed = indexLines.filter((l) => INDEX_LINE.test(l)).flatMap((l) => linksOf(l).slice(0, 1));
  const listedPages = new Set(listed.flatMap((target) => toWiki.get(key(target)) ?? []));
  const linked = new Set<Note>();
  const noSource: string[] = [];
  const brokenLinks: { page: string; link: string }[] = [];

  /** The links of a file that lead nowhere, each once. */
  const broken = (page: string, links: string[]) => {
    for (const target of new Set(links)) if (!toWiki.has(key(target)) && !toRaw.has(key(target))) brokenLinks.push({ page, link: target });
  };

  // An index line's own page is an index mismatch, not a broken link too.
  broken(
    "index",
    indexLines.flatMap((l) => linksOf(l).slice(INDEX_LINE.test(l) ? 1 : 0)),
  );

  for (const page of pages) {
    const lines = prose(readFileSync(page.file, "utf8"));
    const links = lines.flatMap(linksOf);

    if (!lines.some((l) => /^Sources:/i.test(l) && linksOf(l).length > 0)) noSource.push(page.name);

    broken(page.name, links);

    for (const note of links.flatMap((target) => toRaw.get(key(target)) ?? [])) linked.add(note);
  }

  const notInIndex = pages.filter((p) => !listedPages.has(p)).map((p) => p.name);
  const indexWithoutPage = [...new Set(listed.filter((target) => !toWiki.has(key(target))))];
  const unlinkedSources = sources.filter((s) => !linked.has(s)).map((s) => s.name);
  const data = { wiki, pages: pages.length, noSource, notInIndex, indexWithoutPage, brokenLinks, unlinkedSources };
  const problems = noSource.length + notInIndex.length + indexWithoutPage.length + brokenLinks.length;

  if (problems === 0) return done(data);

  return act(
    `the wiki has ${problems} ${problems === 1 ? "problem" : "problems"}`,
    "review the pages it names with the lth-lint skill: each fix goes through lth vault wiki, after the user's OK",
    data,
  );
}
