/**
 * The project wiki's health check (#153), reading only: pages with no source, pages and index lines that do not
 * match, and links that lead nowhere; sources no page links are listed apart. What needs reading the pages
 * (contradictions, stale claims) is the lint skill's.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, done, fail, type Result } from "./output.ts";
import { linkTarget, notesIn, notesOf, type Note, type Targets, targets } from "./vault-links.ts";
import { linkAmong, rebuildIndex, wikiPaths } from "./vault-index.ts";
import { placeOf } from "./vault-wiki.ts";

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
 * The notes a line links, as `[[target]]` names them. A link in inline code is none, and a link to a heading of the
 * same page leads to no other. Whichever starts first wins, so a backtick in a note's name opens no code.
 */
const linksOf = (line: string): string[] =>
  [...line.matchAll(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|\[\[([^[\]]+)\]\]/g)]
    .map((m) => linkTarget(m[2] ?? ""))
    .filter((target) => target !== "");

const INDEX_LINE = /^\s*[-*] \[\[/;

/**
 * `lth vault lint`: the wiki's mechanical problems, exit 3 when it finds any. `log.md` is history, never rewritten, so
 * its links are not checked; `raw/` keeps every closed task's note, so one no page links is no problem.
 */
export function lintVault(cwd: string): Result {
  const place = placeOf(cwd);

  if (!("project" in place)) return place;

  const { project } = place;

  const wiki = join(project, "wiki");
  const index = join(wiki, "index.md");
  const link = linkAmong(place.root === undefined ? [wiki, index] : wikiPaths(project));

  if (link) return fail(`${link} is a link: lathe keeps no wiki through one`, "replace the link with the file or folder itself");

  // In the repo git does not carry the index: what is checked is the one its entries give.
  if (place.root !== undefined) rebuildIndex(project, place.name);

  const files = notesIn(wiki);
  const pages = files.filter((f) => f.name !== "index" && f.name !== "log");
  const sources = notesIn(join(project, "raw"));
  const toWiki = targets(project, "wiki", files);
  const toRaw = targets(project, "raw", sources);
  const leads = (to: Targets, target: string) => notesOf(to, target).length > 0;
  const indexLines = existsSync(index) ? prose(readFileSync(index, "utf8")) : [];

  const listed = indexLines.filter((l) => INDEX_LINE.test(l)).flatMap((l) => linksOf(l).slice(0, 1));
  const listedPages = new Set(listed.flatMap((target) => notesOf(toWiki, target)));
  const linked = new Set<Note>();
  const noSource: string[] = [];
  const brokenLinks: { page: string; link: string }[] = [];

  /** The links of a file that lead nowhere, each once. */
  const broken = (page: string, links: string[]) => {
    for (const target of new Set(links)) if (!leads(toWiki, target) && !leads(toRaw, target)) brokenLinks.push({ page, link: target });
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

    for (const note of links.flatMap((target) => notesOf(toRaw, target))) linked.add(note);
  }

  const notInIndex = pages.filter((p) => !listedPages.has(p)).map((p) => p.name);
  const indexWithoutPage = [...new Set(listed.filter((target) => !leads(toWiki, target)))];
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
