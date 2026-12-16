/**
 * The knowledge vault: a task's note written when it closes, and the project wiki's index named before
 * building. The vault's folder is this machine's (`lth config --user set vault <path>`), its project
 * the repo's (`lth config set vault.project <name>`); without both, nothing is read or written. The
 * layout is the one ai-rig keeps, so both write to one vault: `<vault>/<project>/raw/<Category>/` for
 * task notes and `<vault>/<project>/wiki/index.md` for the wiki.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { getValue, readRepoConfig, readUserConfig } from "./config.ts";
import { repoIdentity } from "./identity.ts";
import { readVerdict } from "./judge.ts";
import { scan } from "./publish.ts";
import { LENSES, readReview } from "./review.ts";
import { section, taskFiles, type TaskState } from "./task.ts";

/** The vault's project folder for the repo at `cwd`, or nothing when either setting is missing or unusable. */
export function vaultProject(cwd: string): string | undefined {
  const set = getValue(readUserConfig(), "vault");
  // `~/…` as ai-rig takes it: the user's home, never a folder named `~`.
  const root = typeof set === "string" && /^~(\/|$)/.test(set) ? join(homedir(), set.slice(1)) : set;
  const project = getValue(readRepoConfig(repoIdentity(cwd).id), "vault.project");

  if (typeof root !== "string" || root.trim() === "" || typeof project !== "string" || project.trim() === "") return undefined;

  // A relative folder would resolve against wherever lth runs: the repo itself (ADR 0002).
  if (!isAbsolute(root)) return undefined;

  // The project is one folder name: never a path that leaves the vault.
  if (/[/\\]/.test(project) || project === "." || project === "..") return undefined;

  return join(root, project);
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
export const fileName = (issue: string, title: string) => {
  const clean = nfc(title)
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trimEnd();

  return `${nfc(issue)} - ${clean || "untitled"}.md`;
};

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

/** The note's text: intent, criteria with their evidence, decisions, review rounds and links. */
export function noteText(dir: string, task: TaskState, prUrl?: string): string {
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
    part("Links", [`- Issue: ${task.url}`, `- Branch: \`${task.branch}\``, ...(prUrl ? [`- Pull request: ${prUrl}`] : [])].join("\n")),
  ].join("\n");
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
): { note: string; written: boolean; warning?: string } | { note: "none" } | { note: "not written"; findings: string[] } {
  try {
    const project = vaultProject(cwd);

    if (!project) return { note: "none" };

    // The vault's folder must be there: a typo or a disk not mounted gets no note made up for it.
    if (!isDir(join(project, ".."))) return { note: "not written", findings: [`the vault folder ${join(project, "..")} does not exist`] };

    const found = findNote(project, task.issue);

    if (found) return { note: found, written: false };

    // A big task's folder holds its note, as ai-rig keeps it.
    const folder = taskFolder(project, task.issue);
    const file = folder ? join(folder, `${nfc(task.issue)} - notes.md`) : notePath(project, task);
    const text = noteText(dir, task, prUrl);
    const { findings, warning } = scan(text, cwd, home, "the task note");

    if (findings.length > 0) return { note: "not written", findings: findings.map((f) => `${f.kind} in ${f.where}`) };

    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(file, text, { flag: "wx", mode: 0o600 });

    return { note: file, written: true, ...(warning ? { warning } : {}) };
  } catch (e) {
    // The close already happened: what failed here is said, and a rerun of the close tries again.
    const why = e instanceof Error ? e.message : String(e);

    return { note: "not written", findings: [`the vault could not be used: ${why}`] };
  }
}
