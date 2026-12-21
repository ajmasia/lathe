/**
 * The knowledge vault: a task's note written when it closes, and the project wiki's index named before
 * building. The vault's folder is this machine's (`lth config --user set vault <path>`), its project
 * the repo's (`lth config set vault.project <name>`); without both, nothing is read or written. The
 * layout is the one ai-rig keeps, so both write to one vault: `<vault>/<project>/raw/<Category>/` for
 * task notes and `<vault>/<project>/wiki/index.md` for the wiki.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { getValue, readRepoConfig, readUserConfig } from "./config.ts";
import { repoIdentity } from "./identity.ts";
import { readVerdict } from "./judge.ts";
import { scan } from "./publish.ts";
import { LENSES, readReview } from "./review.ts";
import { section, taskFiles, type TaskState } from "./task.ts";

/** The vault's folder as lathe takes it: `~/…` as ai-rig takes it, the user's home, never a folder named `~`. */
const expand = (value: string) => (/^~(\/|$)/.test(value) ? join(homedir(), value.slice(1)) : value);

/**
 * Why lathe cannot use a value of `vault` or `vault.project`, or nothing when it can (or the key is neither):
 * the one rule for what `lth config set` accepts and what lathe reads.
 */
export function vaultSettingProblem(key: string, value: unknown): string | undefined {
  if ((key === "vault" || key === "vault.project") && value !== undefined && value !== null && typeof value !== "string")
    return `${key} ${JSON.stringify(value)} is not text: set it to ${key === "vault" ? "the vault's absolute folder" : "one folder name inside the vault"}`;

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
  const setting = user ? "vault" : "vault.project";

  if (key.startsWith(`${setting}.`)) return `${key} would turn ${setting} into a map lathe cannot use: set ${setting} itself`;

  if (setting.startsWith(`${key}.`)) return `${key} holds ${setting}: setting it would drop ${setting}`;

  return key === setting ? vaultSettingProblem(key, value) : undefined;
}

/**
 * The repo's vault: its project folder, why a setting there cannot be used, or neither when either setting is
 * missing (a repo may not use a vault).
 */
export function vault(cwd: string): { project: string } | { problem: string } | Record<string, never> {
  const root = getValue(readUserConfig(), "vault");
  const project = getValue(readRepoConfig(repoIdentity(cwd).id), "vault.project");

  if (root === undefined || root === null || project === undefined || project === null) return {};

  const problem = vaultSettingProblem("vault", root) ?? vaultSettingProblem("vault.project", project);

  if (problem) return { problem };

  return { project: join(expand(String(root)), String(project)) };
}

/** The vault's project folder for the repo at `cwd`, or nothing when either setting is missing or unusable. */
export function vaultProject(cwd: string): string | undefined {
  const found = vault(cwd);

  return "project" in found ? found.project : undefined;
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

/** The project wiki's index, when the vault has one; a settings file that cannot be read names none. */
export function wikiIndex(cwd: string): string | undefined {
  try {
    const project = vaultProject(cwd);
    const index = project ? join(project, "wiki", "index.md") : undefined;

    return index && existsSync(index) ? index : undefined;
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

/** The note's text: intent, criteria with their evidence, decisions, review rounds, the retro and links. */
export function noteText(dir: string, task: TaskState, prUrl?: string, retro?: string): string {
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
    part("Judge", verdict ? `${verdict.round} rounds; ${verdict.criteria.map((c) => `${c.n} ${c.verdict}`).join(", ")}` : ""),
    part("Review", rounds.join("\n")),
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
function within(project: string, path: string): boolean {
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

    if (!isDir(join(project, ".."))) return `the vault folder ${join(project, "..")} does not exist`;

    const found = isDir(project) ? findNote(project, task.issue) : undefined;

    if (found) return retroProblemIn(project, found);

    const folder = isDir(project) ? taskFolder(project, task.issue) : undefined;
    const file = folder ? join(folder, "note.md") : notePath(project, task);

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
): { note: string; written: boolean; retro?: string; warning?: string } | { note: "none" } | { note: "not written"; findings: string[] } {
  try {
    const settings = vault(cwd);

    if ("problem" in settings) return { note: "not written", findings: [settings.problem] };

    if (!("project" in settings)) return { note: "none" };

    const { project } = settings;

    // The vault's folder must be there: a typo or a disk not mounted gets no note made up for it.
    if (!isDir(join(project, ".."))) return { note: "not written", findings: [`the vault folder ${join(project, "..")} does not exist`] };

    const found = findNote(project, task.issue);

    // A note already there is never written again; a retro it lacks is added to it.
    if (found) return { note: found, written: false, ...(retro === undefined ? {} : { retro: addRetro(project, found, retro) }) };

    // A big task's folder holds its note, as ai-rig keeps it.
    const folder = taskFolder(project, task.issue);
    const file = folder ? join(folder, `${nfc(task.issue)} - notes.md`) : notePath(project, task);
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
