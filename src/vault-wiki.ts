/**
 * The project wiki kept as Karpathy's LLM wiki (#152): its schema written once, a page written after its
 * preview with its source, the index and the log, and a source that is not a task added to `raw/`. Every
 * text goes through the scanner; nothing is written outside the wiki's folder. In the repo (ADR 0043) they are files of
 * the task's branch, which the user approves in its pull request.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { act, done, fail, type Result } from "./output.ts";
import { quoted, readBody, scanParts } from "./publish.ts";
import { cleanName, type Place, vault } from "./vault.ts";
import { addEntry, indexWith, linkAmong, logWith, rebuildIndex, unmarked, wikiPaths } from "./vault-index.ts";
import { linkTarget, notesIn, notesOf, targets } from "./vault-links.ts";
import { linked, offBranch, prepareRepo } from "./vault-repo.ts";
import { SCHEMA } from "./vault-schema.ts";

const NO_VAULT = "no vault set for this repo: lth config set vault.place repo, or the absolute folder of a wiki outside it";

/** Where the repo's wiki is, or the answer that ends the command: skipped with no vault, refused with an unusable one. */
export function placeOf(cwd: string): Place | Result {
  const found = vault(cwd);

  if ("problem" in found) return fail(found.problem, "fix the setting with lth config set");

  if (!("project" in found)) return done({ skipped: NO_VAULT });

  // The folder it goes in must be there: a typo or a disk not mounted gets no folder made up for it.
  if (found.root === undefined && !isDir(join(found.project, "..")))
    return fail(
      `the vault folder ${join(found.project, "..")} does not exist`,
      "check lth config get vault.place, or lth config --user get vault",
    );

  return found;
}

const isDir = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** `lth vault init`: the project's schema, `AGENTS.md`, written once; one already there is never overwritten. */
export function initVault(cwd: string): Result {
  const place = placeOf(cwd);

  if (!("project" in place)) return place;

  const { project } = place;
  const schema = join(project, "AGENTS.md");
  const link = linkAmong([schema]);

  if (link) return linked(link);

  const had = existsSync(schema);
  // In the repo it writes the schema too, with what git leaves out.
  const refused = prepareRepo(cwd, place);

  if (refused) return refused;

  if (existsSync(schema)) return done({ schema, written: !had });

  mkdirSync(project, { recursive: true, mode: 0o700 });
  writeFileSync(schema, SCHEMA, { flag: "wx", mode: 0o600 });

  return done({ schema, written: true });
}

/** A page's name: a slug, so never a path. */
export const isSlug = (page: string) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(page);

/** Every note under a folder, recursively. */
function notesUnder(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .map((f) => join(folder, f))
    .filter((f) => f.endsWith(".md") && isFile(f));
}

/**
 * The source a page cites, as its wiki link's name: a note in `raw/`, named as a link names it (`[[name]]`, with
 * or without `.md`, or by its path) and found by the rule the lint follows links by, so the name in a link is the
 * same note here (#206). Anything else, anything that resolves outside `raw/`, or a name two notes share (a link
 * that would not say which), is not a source.
 */
export function resolveSource(project: string, source: string): { name: string } | { problem: string } {
  const raw = join(project, "raw");
  const name = source.replace(/^\[\[|\]\]$/g, "").trim();
  const missing = { problem: `the source ${JSON.stringify(source)} is not a note in raw/` };

  if (name === "" || !isDir(raw)) return missing;

  const notes = targets(project, "raw", notesIn(raw));
  const led = notesOf(notes, name);

  // A whole path inside `raw/` says which note, though it may also end the path of another.
  const byPath = name.includes("/") ? led.filter((n) => n.name === name || `${n.name}.md` === name) : [];
  const found = byPath.length > 0 ? byPath : led;

  if (found.length > 1)
    return {
      problem: `the source ${JSON.stringify(source)} names ${found.length} notes in raw/: ${found.map((n) => `${n.name}.md`).join(", ")}`,
    };

  const note = found[0];

  if (!note) return missing;

  // A note whose name another note shares is linked by its path, so the link says which.
  const links = [basename(note.name), note.name, `raw/${note.name}`];

  return { name: links.find((link) => notesOf(notes, link).length === 1) ?? note.name };
}

/** The wiki links on a page's `Sources:` and `Earlier sources:` lines. */
const sourceLinks = (text: string) =>
  text
    .split("\n")
    .filter((l) => /^(Earlier sources|Sources):/i.test(l))
    .flatMap((l) => [...l.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]!));

/**
 * The page's text: the body without source lines of its own, then its new source and, behind it, every earlier
 * one the page or the body named that is still in `raw/`, newest first; with those dropped, no longer there, a
 * broken link on a source line can be fixed.
 */
export function pageText(project: string, body: string, source: string, before: string): { text: string; dropped: string[] } {
  const own = body
    .split("\n")
    .filter((l) => !/^(Earlier sources|Sources):/i.test(l))
    .join("\n")
    .trimEnd();
  const raw = targets(project, "raw", notesIn(join(project, "raw")));
  const inRaw = (s: string) => notesOf(raw, linkTarget(s)).length > 0;
  const named = [...new Set([...sourceLinks(before), ...sourceLinks(body)])].filter((s) => s !== source);
  const earlier = named.filter(inRaw);
  const text = `${own}\n\nSources: [[${source}]]\n${earlier.length > 0 ? `Earlier sources: ${earlier.map((s) => `[[${s}]]`).join(", ")}\n` : ""}`;

  return { text, dropped: named.filter((s) => !inRaw(s)) };
}

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

/**
 * `lth vault wiki <page> --body-file <f> --summary <line> --source <note> [--approve <hash>]`: a page of the
 * project wiki. The first call is its preview (the page's text, new or updated, the index and log lines, and a
 * hash); with the hash the user approved, the page is written, its index line set and a log line appended.
 */
export function wikiPage(
  cwd: string,
  home: string,
  page: string,
  opts: { file: string; summary: string; source: string; approve?: string },
): Result {
  const place = placeOf(cwd);

  if (!("project" in place)) return place;

  const { project } = place;

  const refused = offBranch(cwd, place);

  if (refused) return refused;

  if (page === "index" || page === "log")
    return fail(`the page ${page} would overwrite the wiki's ${page}.md, which lathe keeps`, "give the page another name");

  if (!isSlug(page))
    return fail(`the page ${JSON.stringify(page)} is not a slug`, "name a page with a-z, 0-9 and single dashes, as wiki/<page>.md");

  const summary = opts.summary.trim();

  if (summary === "" || /[\r\n]/.test(summary))
    return fail("the summary is the page's one line in the index", 'give it as --summary "<what it answers>"');

  const resolved = resolveSource(project, opts.source);

  if ("problem" in resolved)
    return fail(resolved.problem, "name one note in raw/ as its wiki link names it, or add it first with lth vault source");

  const source = resolved.name;

  const body = readBody(opts.file, "the page");
  const file = join(project, "wiki", `${page}.md`);
  const link = linkAmong([file, ...wikiPaths(project)]);

  if (link) return linked(link);

  // In the repo the index is what the entries say, another branch's included once merged.
  if (place.root !== undefined) rebuildIndex(project, place.name);

  const before = read(file);
  const status = existsSync(file) ? "updated" : "new";
  const { text, dropped } = pageText(project, body, source, before);
  const { findings, warning } = scanParts(
    [
      { where: "the page", text },
      { where: "the summary", text: summary },
    ],
    cwd,
    home,
  );

  if (findings.length > 0)
    return fail(
      `the page would write ${findings.map((f) => `${f.kind} in ${f.where}`).join(", ")} to the vault`,
      "take it out and preview again",
    );

  const indexLine = `- [[${page}]] — ${summary}`;
  const index = join(project, "wiki", "index.md");

  // A page approved again, or proposed as it is, changes nothing: no write, and no log line for it.
  if (status === "updated" && before === text && read(index).split("\n").includes(indexLine))
    return done({ page: file, status: "unchanged", ...(warning ? { warning } : {}) });

  const logLine = `- ${new Date().toISOString().slice(0, 10)} · [[${page}]] · [[${source}]] (${status})`;
  // The hash names the page it replaces too, so one that changed since its preview is told apart and never overwritten.
  const replaces = sha(status === "new" ? "new" : `was\0${before}`).slice(0, 16);
  const hash = `${sha(JSON.stringify({ project, page, status, text, summary, source }))}-${replaces}`;
  const droppedSources = dropped.length > 0 ? { droppedSources: dropped } : {};
  const preview = { page: file, status, text, ...droppedSources, indexLine, logLine, hash, ...(warning ? { warning } : {}) };
  const again = `lth vault wiki ${page} --body-file ${quoted(opts.file)} --summary ${quoted(summary)} --source ${quoted(opts.source)}`;

  if (opts.approve?.includes("-") && !opts.approve.endsWith(`-${replaces}`))
    return act(
      `the page ${page} changed since lathe read it for its preview, by another session, another machine or by hand: nothing was written`,
      `read ${file} again, keep what it has now in your text, and preview it again`,
      { ...preview, changed: true },
    );

  if (opts.approve !== hash)
    return act(
      opts.approve === undefined
        ? `preview of the wiki page ${page} (${status})`
        : "the approved hash is not this preview's: nothing was written",
      `${place.root === undefined ? "after the user's OK" : "in the repo the user approves it in the pull request, so write it on this branch"}: ${again} --approve ${hash}`,
      preview,
    );

  const wiki = join(project, "wiki");
  const log = join(wiki, "log.md");
  const written = { page: file, status, index, log, logLine, ...(warning ? { warning } : {}) };

  if (place.root !== undefined) {
    const unready = prepareRepo(cwd, place);

    if (unready) return unready;

    mkdirSync(wiki, { recursive: true });
    writeFileSync(file, text);

    const entry = addEntry(project, page, summary, logLine);

    rebuildIndex(project, place.name);

    return done({ ...written, entry });
  }

  mkdirSync(wiki, { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
  writeFileSync(index, indexWith(unmarked(read(index)), place.name, page, summary), { mode: 0o600 });
  writeFileSync(log, logWith(unmarked(read(log)), logLine), { mode: 0o600 });

  return done(written);
}

const KINDS = { research: "Research", decision: "Decisions" } as const;

/**
 * `lth vault source <name> --body-file <f> [--kind research|decision]`: a source that is not a task, added to
 * `raw/Research` (by default) or `raw/Decisions` through the scanner; one already there is never overwritten.
 */
export function addSource(cwd: string, home: string, name: string, opts: { file: string; kind?: string }): Result {
  const place = placeOf(cwd);

  if (!("project" in place)) return place;

  const { project } = place;

  const refused = offBranch(cwd, place);

  if (refused) return refused;

  const kind = opts.kind ?? "research";

  if (!Object.hasOwn(KINDS, kind))
    return fail(`a source is research or a decision, not ${JSON.stringify(kind)}`, "--kind research | --kind decision");

  const clean = cleanName(name);

  // `<issue> - …` is how a task's note is found: a source named so would be taken for that task's note.
  if (/^\S+ - /.test(clean))
    return fail(`the source ${JSON.stringify(clean)} is named as a task's note is`, "give it a name that does not start with `<id> - `");

  const text = readBody(opts.file, "the source");
  const file = join(project, "raw", KINDS[kind as keyof typeof KINDS], `${clean}.md`);
  const raw = join(project, "raw");
  const link = linkAmong([raw, join(file, ".."), file]);

  if (link) return linked(link);

  const same = (f: string) => basename(f).normalize("NFC").toLowerCase() === `${clean}.md`.toLowerCase();
  const taken = existsSync(file) ? file : isDir(raw) ? notesUnder(raw).find(same) : undefined;

  // A name another note has would make its wiki link ambiguous; one already there is never overwritten.
  if (taken)
    return act(`a note named ${clean} is already in raw/ (${taken}): a source is never overwritten`, "give the new one another name");

  const { findings, warning } = scanParts([{ where: "the source", text }], cwd, home);

  if (findings.length > 0)
    return fail(`the source would write ${findings.map((f) => f.kind).join(", ")} to the vault`, "take it out and add it again");

  const unready = prepareRepo(cwd, place);

  if (unready) return unready;

  const inRepo = place.root !== undefined;

  mkdirSync(join(file, ".."), { recursive: true, ...(inRepo ? {} : { mode: 0o700 }) });
  writeFileSync(file, text, { flag: "wx", ...(inRepo ? {} : { mode: 0o600 }) });

  return done({ source: file, link: `[[${basename(file, ".md")}]]`, ...(warning ? { warning } : {}) });
}
