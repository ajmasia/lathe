/**
 * The project wiki kept as Karpathy's LLM wiki (#152): its schema written once, a page written after its
 * preview with its source, the index and the log, and a source that is not a task added to `raw/`. Every
 * text goes through the scanner; nothing is written outside `<vault>/<project>/`.
 */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { act, done, fail, type Result } from "./output.ts";
import { quoted, readBody, scanParts } from "./publish.ts";
import { cleanName, vault } from "./vault.ts";
import { linkTarget, notesIn, notesOf, targets } from "./vault-links.ts";
import { SCHEMA } from "./vault-schema.ts";

const NO_VAULT = "no vault set for this repo: lth config --user set vault <path>, then lth config set vault.project <name>";

/** The repo's vault project, its folder there, or the answer that ends the command: skipped with no vault, refused with an unusable one. */
export function projectOf(cwd: string): string | Result {
  const found = vault(cwd);

  if ("problem" in found) return fail(found.problem, "fix the setting with lth config set");

  if (!("project" in found)) return done({ skipped: NO_VAULT });

  // The vault's folder must be there: a typo or a disk not mounted gets no folder made up for it.
  if (!isDir(join(found.project, "..")))
    return fail(`the vault folder ${join(found.project, "..")} does not exist`, "check lth config --user get vault");

  return found.project;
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

/**
 * The first of these paths that is a link, if one is: a write through it would land wherever it points, outside the
 * vault's project folder, and the preview would not show that file.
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

const linked = (path: string) =>
  fail(`${path} is a link: lathe writes nothing through one`, "replace the link with the file or folder itself");

/** `lth vault init`: the project's schema, `AGENTS.md`, written once; one already there is never overwritten. */
export function initVault(cwd: string): Result {
  const project = projectOf(cwd);

  if (typeof project !== "string") return project;

  const schema = join(project, "AGENTS.md");

  const link = linkAmong([schema]);

  if (link) return linked(link);

  if (existsSync(schema)) return done({ schema, written: false });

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
 * The source a page cites, as its wiki link's name: a note in `raw/`, named as a link names it (`[[name]]`,
 * with or without `.md`) or by its path inside `raw/`. Anything else, anything that resolves outside `raw/`, or a
 * name two notes share (a link that would not say which), is not a source.
 */
export function resolveSource(project: string, source: string): { name: string } | { problem: string } {
  const raw = join(project, "raw");
  const name = source.replace(/^\[\[|\]\]$/g, "").trim();
  const missing = { problem: `the source ${JSON.stringify(source)} is not a note in raw/` };

  if (name === "" || !isDir(raw) || isAbsolute(name)) return missing;

  const inside = (file: string) => {
    const rel = relative(realpathSync(raw), realpathSync(file));

    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  };

  const withMd = name.endsWith(".md") ? name : `${name}.md`;
  const candidates = name.includes("/") || name.includes(sep) ? [join(raw, withMd)] : notesUnder(raw).filter((f) => basename(f) === withMd);
  const found = candidates.filter((f) => isFile(f) && inside(f));

  if (found.length > 1)
    return {
      problem: `the source ${JSON.stringify(source)} names ${found.length} notes in raw/: ${found.map((f) => relative(raw, f)).join(", ")}`,
    };

  if (!found[0]) return missing;

  // A note named by its path whose name another note shares is linked by its path, so the link says which.
  const bare = basename(found[0]);
  const shared = notesUnder(raw).filter((f) => basename(f) === bare).length > 1;

  return { name: shared ? relative(raw, found[0]).slice(0, -".md".length) : basename(found[0], ".md") };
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

/** The index with the page's line set: replaced where the page has one, added at the end otherwise. */
export function indexWith(index: string, project: string, page: string, summary: string): string {
  const line = `- [[${page}]] — ${summary}`;
  const text = index === "" ? `# ${basename(project)} wiki\n\nOne line per page: \`- [[page]] — what it answers\`.\n\n` : index;
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.startsWith(`- [[${page}]] `));

  if (at >= 0) {
    lines[at] = line;

    return lines.join("\n");
  }

  return `${text.trimEnd()}\n${line}\n`;
}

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
  const project = projectOf(cwd);

  if (typeof project !== "string") return project;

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
  const link = linkAmong([join(project, "wiki"), file, join(project, "wiki", "index.md"), join(project, "wiki", "log.md")]);

  if (link) return linked(link);

  const status = existsSync(file) ? "updated" : "new";
  const { text, dropped } = pageText(project, body, source, read(file));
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
  if (status === "updated" && read(file) === text && read(index).split("\n").includes(indexLine))
    return done({ page: file, status: "unchanged", ...(warning ? { warning } : {}) });

  const logLine = `- ${new Date().toISOString().slice(0, 10)} · [[${page}]] · [[${source}]] (${status})`;
  const hash = createHash("sha256").update(JSON.stringify({ project, page, status, text, summary, source }), "utf8").digest("hex");
  const droppedSources = dropped.length > 0 ? { droppedSources: dropped } : {};
  const preview = { page: file, status, text, ...droppedSources, indexLine, logLine, hash, ...(warning ? { warning } : {}) };
  const again = `lth vault wiki ${page} --body-file ${quoted(opts.file)} --summary ${quoted(summary)} --source ${quoted(opts.source)}`;

  if (opts.approve !== hash)
    return act(
      opts.approve === undefined
        ? `preview of the wiki page ${page} (${status})`
        : "the approved hash is not this preview's: nothing was written",
      `after the user's OK: ${again} --approve ${hash}`,
      preview,
    );

  const wiki = join(project, "wiki");
  const log = join(wiki, "log.md");

  mkdirSync(wiki, { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
  writeFileSync(index, indexWith(read(index), project, page, summary), { mode: 0o600 });

  if (!existsSync(log)) writeFileSync(log, "# Log\n\nWhat entered the wiki and where it came from, newest last.\n\n", { mode: 0o600 });

  const logged = read(log);

  appendFileSync(log, `${logged.endsWith("\n") ? "" : "\n"}${logLine}\n`);

  return done({ page: file, status, index, log, logLine, ...(warning ? { warning } : {}) });
}

const KINDS = { research: "Research", decision: "Decisions" } as const;

/**
 * `lth vault source <name> --body-file <f> [--kind research|decision]`: a source that is not a task, added to
 * `raw/Research` (by default) or `raw/Decisions` through the scanner; one already there is never overwritten.
 */
export function addSource(cwd: string, home: string, name: string, opts: { file: string; kind?: string }): Result {
  const project = projectOf(cwd);

  if (typeof project !== "string") return project;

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

  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { flag: "wx", mode: 0o600 });

  return done({ source: file, link: `[[${basename(file, ".md")}]]`, ...(warning ? { warning } : {}) });
}
