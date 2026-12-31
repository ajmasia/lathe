/**
 * The knowledge vault: a task's note, and the project wiki's index named before building. Where a repo's wiki is
 * (ADR 0043) is `vault.place`: `repo`, a folder outside it, or `none`; without it, the vault's folder is this machine's
 * (`lth config --user set vault <path>`) and its project the repo's (`lth config set vault.project <name>`), and
 * without both, nothing is read or written. The layout is the one ai-rig keeps, the same in every place:
 * `raw/<Category>/` for task notes and `wiki/index.md` for the wiki.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { getValue, readRepoConfig, readUserConfig } from "./config.ts";
import { mainWorktree } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { readVerdict } from "./judge.ts";
import { scan } from "./publish.ts";
import { LENSES, readReview } from "./review.ts";
import { section, taskFiles, type TaskState } from "./task.ts";
import { linkAmong, outsideName, rebuildIndex, wikiPaths } from "./vault-index.ts";

/** The vault's folder as lathe takes it: `~/…` as ai-rig takes it, the user's home, never a folder named `~`. */
const expand = (value: string) => (/^~(\/|$)/.test(value) ? join(homedir(), value.slice(1)) : value);

const PLACES = "repo, none or the absolute folder of a wiki outside the repo";

/** Where a wiki kept in its repo lives (ADR 0043). */
export const REPO_WIKI = "docs/wiki";

/**
 * Why lathe cannot use a value of `vault`, `vault.place` or `vault.project`, or nothing when it can (or the key is neither):
 * the one rule for what `lth config set` accepts and what lathe reads.
 */
export function vaultSettingProblem(key: string, value: unknown): string | undefined {
  if (
    (key === "vault" || key === "vault.project" || key === "vault.place") &&
    value !== undefined &&
    value !== null &&
    typeof value !== "string"
  )
    return `${key} ${JSON.stringify(value)} is not text: set it to ${key === "vault" ? "the vault's absolute folder" : key === "vault.place" ? PLACES : "one folder name inside the vault"}`;

  if (key === "vault.place" && value !== "repo" && value !== "none" && !isAbsolute(expand(String(value ?? ""))))
    return `vault.place ${JSON.stringify(value)} is no place for the wiki: set ${PLACES}`;

  if (key === "vault") {
    if (typeof value !== "string" || value.trim() === "") return `vault ${JSON.stringify(value)} is empty: set the vault's absolute folder`;

    // A relative folder would resolve against wherever lth runs: the repo itself (ADR 0002).
    if (!isAbsolute(expand(value)))
      return `vault ${JSON.stringify(value)} is not an absolute path (after ~ is expanded): lathe would resolve it against wherever it runs`;
  }

  if (key === "vault.project") {
    if (typeof value !== "string" || value.trim() === "")
      return `vault.project ${JSON.stringify(value)} is empty: set one folder name inside the vault`;

    // The project is one folder name: never a path that leaves the vault.
    if (/[/\\]/.test(value) || value === "." || value === "..")
      return `vault.project ${JSON.stringify(value)} is not one folder name inside the vault`;
  }

  return undefined;
}

/**
 * Why `lth config set` refuses a key and value for the vault, or nothing: the vault's folder is this machine's
 * (`user`) and its project the repo's, each checked where lathe reads it; a key below either would turn it into a map,
 * one above it would drop it.
 */
export function vaultSetProblem(user: boolean, key: string, value: string): string | undefined {
  const setting = user ? "vault" : key.startsWith("vault.place") ? "vault.place" : "vault.project";

  if (key.startsWith(`${setting}.`)) return `${key} would turn ${setting} into a map lathe cannot use: set ${setting} itself`;

  if (setting.startsWith(`${key}.`)) return `${key} holds ${setting}: setting it would drop ${setting}`;

  return key === setting ? vaultSettingProblem(key, value) : undefined;
}

/** A repo's wiki: its folder, what its index is called, and the checkout's top when it is kept in the repo. */
export interface Place {
  project: string;
  name: string;
  root?: string;
}

/**
 * The repo's vault: where its wiki is, why a setting there cannot be used, or neither when it has none (a repo may not
 * use a vault). `vault.place` wins over the vault and its project, which a repo set up before it still uses.
 */
export function vault(cwd: string): Place | { problem: string } | { none: true } {
  const { id, root } = repoIdentity(cwd);
  const config = readRepoConfig(id);
  const place = getValue(config, "vault.place");

  if (place !== undefined && place !== null) {
    const problem = vaultSettingProblem("vault.place", place) ?? insideProblem(cwd, String(place));

    if (problem) return { problem };

    if (place === "none") return { none: true };

    if (place !== "repo") return outside(expand(String(place)));

    const project = join(root, REPO_WIKI);
    // A branch by others could turn the folder into a link: lathe would read and write wherever it points.
    const link = linkAmong([join(project, ".."), project]);

    if (link) return { problem: `${link} is a link: lathe keeps no wiki through one` };

    return { project, name: id.startsWith("root/") ? basename(mainWorktree(cwd) ?? root) : basename(id), root };
  }

  const folder = getValue(readUserConfig(), "vault");
  const project = getValue(config, "vault.project");

  if (folder === undefined || folder === null || project === undefined || project === null) return { none: true };

  const problem = vaultSettingProblem("vault", folder) ?? vaultSettingProblem("vault.project", project);

  if (problem) return { problem };

  return outside(join(expand(String(folder)), String(project)));
}

const outside = (project: string): Place => ({ project, name: outsideName(project) });

/** Why a folder given as a place outside the repo is not one: it is inside the checkout, where nobody would review what lathe writes. */
export function insideProblem(cwd: string, place: string): string | undefined {
  if (!isAbsolute(expand(place))) return undefined;

  const { root } = repoIdentity(cwd);
  const holds = [root, mainWorktree(cwd) ?? root].some((top) => within(top, expand(place)));

  return holds ? `vault.place ${JSON.stringify(place)} is inside the repo: a wiki in the repo is \`repo\`, at ${REPO_WIKI}/` : undefined;
}

/** Why a vault setting of the repo at `cwd` cannot be used, if one cannot; a settings file that cannot be read names none. */
export function vaultProblem(cwd: string): string | undefined {
  try {
    const found = vault(cwd);

    return "problem" in found ? found.problem : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The project wiki's index, when there is one; a settings file that cannot be read names none. In the repo it is
 * rebuilt first, as git does not carry it.
 */
export function wikiIndex(cwd: string): string | undefined {
  try {
    const place = vault(cwd);

    if (!("project" in place)) return undefined;

    if (place.root !== undefined) {
      if (linkAmong(wikiPaths(place.project))) return undefined;

      rebuildIndex(place.project, place.name);
    }

    const index = join(place.project, "wiki", "index.md");

    return existsSync(index) ? index : undefined;
  } catch {
    return undefined;
  }
}

const nfc = (s: string) => s.normalize("NFC");

const isDir = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * A title as a file name, as ai-rig names it: no folder separators, no characters a disk or a wiki link
 * refuses, cut to 80 characters, in NFC.
 */
export const fileName = (issue: string, title: string) => `${nfc(issue)} - ${cleanName(title)}.md`;

/** A name a disk and a wiki link take, as ai-rig writes it: no folder separators, cut to 80 characters, in NFC. */
export const cleanName = (name: string) =>
  nfc(name)
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trimEnd() || "untitled";

/**
 * The task's note already in the vault, whoever wrote it and wherever it was filed: a `<issue> - ` file
 * in any category, or inside a `<issue> - …/` folder, compared as ai-rig does (NFC, any case).
 */
export function findNote(project: string, issue: string): string | undefined {
  const raw = join(project, "raw");
  const prefix = nfc(`${issue} - `).toLowerCase();
  const mine = (f: string) => nfc(f).toLowerCase().startsWith(prefix);

  if (!isDir(raw)) return undefined;

  for (const category of readdirSync(raw).filter((c) => isDir(join(raw, c)))) {
    for (const f of readdirSync(join(raw, category)).filter(mine).sort()) {
      const path = join(raw, category, f);

      if (!isDir(path)) {
        if (f.endsWith(".md")) return path;

        continue;
      }

      const inside = readdirSync(path)
        .filter((x) => mine(x) && x.endsWith(".md"))
        .sort();

      if (inside[0]) return join(path, inside[0]);
    }
  }

  return undefined;
}

/** Where a task with no note yet gets it: inside the folder ai-rig keeps for a big task, else by its category. */
export function newNote(project: string, task: TaskState): string {
  const folder = taskFolder(project, task.issue);

  return folder ? join(folder, `${nfc(task.issue)} - notes.md`) : notePath(project, task);
}

/** A `<issue> - …/` task folder ai-rig keeps for a big task, with no note in it yet. */
function taskFolder(project: string, issue: string): string | undefined {
  const raw = join(project, "raw");
  const prefix = nfc(`${issue} - `).toLowerCase();

  if (!isDir(raw)) return undefined;

  for (const category of readdirSync(raw).filter((c) => isDir(join(raw, c)))) {
    const folder = readdirSync(join(raw, category))
      .filter((f) => nfc(f).toLowerCase().startsWith(prefix) && isDir(join(raw, category, f)))
      .sort()[0];

    if (folder) return join(raw, category, folder);
  }

  return undefined;
}

/** Where the task's note goes: bugs apart from the rest, by the branch's type. */
export function notePath(project: string, task: TaskState): string {
  const category = /^fix\//.test(task.branch) ? "Bugs" : "Features";

  return join(project, "raw", category, fileName(task.issue, task.title));
}

/** What a note committed before the review says of it: how it ended is on the pull request. */
const LATER = "Not run yet when this note was committed: how it ended is on the task's pull request.";

/**
 * The note's text: intent, criteria with their evidence, decisions, review rounds, the retro and links; `early`, the one
 * a task's own branch carries, written before the review and the judge.
 */
export function noteText(dir: string, task: TaskState, prUrl?: string, retro?: string, early = false): string {
  const work = existsSync(taskFiles(dir).work) ? readFileSync(taskFiles(dir).work, "utf8") : "";
  const verdict = readVerdict(dir);
  const rounds = LENSES.flatMap((lens) => {
    const review = readReview(dir, lens);

    return review ? [`- ${lens}: ${review.seq} rounds, ${review.findings.length} findings in the last`] : [];
  });
  const part = (name: string, text: string) => `## ${name}\n\n${text.trim() || "none"}\n`;

  return [
    `# ${task.issue} ${task.title}\n`,
    part("Intent", section(work, "Intent")),
    part("Criteria", section(work, "Criteria")),
    part("Evidence", section(work, "Evidence")),
    part(
      "Judge",
      early ? LATER : verdict ? `${verdict.round} rounds; ${verdict.criteria.map((c) => `${c.n} ${c.verdict}`).join(", ")}` : "",
    ),
    part("Review", early ? LATER : rounds.join("\n")),
    part("Decisions", section(work, "Decisions")),
    part("Retro", retro ?? ""),
    part("Links", [`- Issue: ${task.url}`, `- Branch: \`${task.branch}\``, ...(prUrl ? [`- Pull request: ${prUrl}`] : [])].join("\n")),
  ].join("\n");
}

/**
 * The retro added to a note already written: in place of its empty `## Retro`, or as a new one at its end. A note
 * that holds a retro keeps it. The retro went through the scanner and the user's preview at close.
 */
function addRetro(project: string, note: string, retro: string): string {
  const problem = retroProblemIn(project, note);

  if (problem) return `not added: ${problem}`;

  const text = readFileSync(note, "utf8");
  const empty = /^## Retro\n\nnone\n/m;

  if (empty.test(text)) {
    writeFileSync(
      note,
      text.replace(empty, () => `## Retro\n\n${retro.trim()}\n`),
    );

    return "added";
  }

  writeFileSync(note, `${text.trimEnd()}\n\n## Retro\n\n${retro.trim()}\n`);

  return "added";
}

/** Whether `path`, once its links are followed, is inside `project`; a path not there yet is judged by its nearest folder. */
export function within(project: string, path: string): boolean {
  let at = path;

  while (!existsSync(at) && join(at, "..") !== at) at = join(at, "..");

  const rel = relative(realpathSync(project), realpathSync(at));

  return !rel.startsWith("..") && !isAbsolute(rel);
}

/** Why a retro cannot be added to the note already there: it leads outside the vault through a link, or holds a retro. */
function retroProblemIn(project: string, note: string): string | undefined {
  // A note that is a link, or reached through a linked folder, would have the retro written wherever it points.
  if (lstatSync(note).isSymbolicLink() || !within(project, note)) return `${note} leads outside the vault through a link`;

  const text = readFileSync(note, "utf8");

  if (/^## Retro$/m.test(text) && !/^## Retro\n\nnone\n/m.test(text)) return `${note} already holds a retro`;

  return undefined;
}

/**
 * Why a retro given at close could not reach the task's note, known before its preview: the note already there cannot
 * take it, or a new one could not be written where it goes. Nothing when it can, or when the repo has no vault (the
 * close says there is no note).
 */
export function retroProblem(cwd: string, home: string, dir: string, task: TaskState, retro: string): string | undefined {
  try {
    const settings = vault(cwd);

    if ("problem" in settings) return settings.problem;

    if (!("project" in settings)) return undefined;

    const { project } = settings;

    if (settings.root !== undefined)
      return "the wiki is in the repo, so the retro goes in the task's branch with lth vault note --retro-file, before the review";

    if (!isDir(join(project, ".."))) return `the vault folder ${join(project, "..")} does not exist`;

    const found = isDir(project) ? findNote(project, task.issue) : undefined;

    if (found) return retroProblemIn(project, found);

    const file = newNote(project, task);

    if (isDir(project) && !within(project, file)) return `${join(file, "..")} leads outside the vault through a link`;

    // The new note goes through the scanner whole: one it would refuse would leave the retro nowhere.
    const { findings } = scan(noteText(dir, task, task.url, retro), cwd, home, "the task note");

    return findings.length > 0
      ? `the task's note would hold ${findings.map((f) => f.kind).join(", ")}: take it out of the work file`
      : undefined;
  } catch (e) {
    return `the vault could not be read: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/**
 * Writes the task's note when the repo has a vault, through the scanner: a finding, or a vault that
 * cannot be read or written, stops the note, never the close. A note already there, lathe's or
 * ai-rig's, is never written again.
 */
export function writeNote(
  dir: string,
  task: TaskState,
  cwd: string,
  home: string,
  prUrl?: string,
  retro?: string,
):
  | { note: string; written: boolean; retro?: string; warning?: string }
  | { note: "none" | "in the repo" }
  | { note: "not written"; findings: string[] } {
  try {
    const settings = vault(cwd);

    if ("problem" in settings) return { note: "not written", findings: [settings.problem] };

    if (!("project" in settings)) return { note: "none" };

    // In the repo the note is a commit of the task's own branch: the close adds nothing to it (ADR 0043).
    if (settings.root !== undefined) return { note: "in the repo" };

    const { project } = settings;

    // The vault's folder must be there: a typo or a disk not mounted gets no note made up for it.
    if (!isDir(join(project, ".."))) return { note: "not written", findings: [`the vault folder ${join(project, "..")} does not exist`] };

    const found = findNote(project, task.issue);

    // A note already there is never written again; a retro it lacks is added to it.
    if (found) return { note: found, written: false, ...(retro === undefined ? {} : { retro: addRetro(project, found, retro) }) };

    const file = newNote(project, task);
    const text = noteText(dir, task, prUrl, retro);
    const { findings, warning } = scan(text, cwd, home, "the task note");

    if (findings.length > 0) return { note: "not written", findings: findings.map((f) => `${f.kind} in ${f.where}`) };

    // A linked raw/, category or task folder would have the note, and its retro, written wherever it points.
    if (isDir(project) && !within(project, file))
      return { note: "not written", findings: [`${join(file, "..")} leads outside the vault through a link`] };

    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(file, text, { flag: "wx", mode: 0o600 });

    return { note: file, written: true, ...(warning ? { warning } : {}) };
  } catch (e) {
    // The close already happened: what failed here is said, and a rerun of the close tries again.
    const why = e instanceof Error ? e.message : String(e);

    return { note: "not written", findings: [`the vault could not be used: ${why}`] };
  }
}
