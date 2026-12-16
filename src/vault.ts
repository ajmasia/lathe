/**
 * The knowledge vault: a task's note written when it closes, and the project wiki's index named before
 * building. The vault's folder is this machine's (`lth config --user set vault <path>`), its project
 * the repo's (`lth config set vault.project <name>`); without both, nothing is read or written. The
 * layout is the one ai-rig keeps, so both write to one vault: `<vault>/<project>/raw/<Category>/` for
 * task notes and `<vault>/<project>/wiki/index.md` for the wiki.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getValue, readRepoConfig, readUserConfig } from "./config.ts";
import { repoIdentity } from "./identity.ts";
import { readVerdict } from "./judge.ts";
import { scan } from "./publish.ts";
import { LENSES, readReview } from "./review.ts";
import { section, taskFiles, type TaskState } from "./task.ts";

/** The vault's project folder for the repo at `cwd`, or nothing when either setting is missing. */
export function vaultProject(cwd: string): string | undefined {
  const root = getValue(readUserConfig(), "vault");
  const project = getValue(readRepoConfig(repoIdentity(cwd).id), "vault.project");

  if (typeof root !== "string" || root.trim() === "" || typeof project !== "string" || project.trim() === "") return undefined;

  // The project is one folder name: never a path that leaves the vault.
  if (/[/\\]/.test(project) || project === "." || project === "..") return undefined;

  return join(root, project);
}

/** The project wiki's index, when the vault has one. */
export function wikiIndex(cwd: string): string | undefined {
  const project = vaultProject(cwd);
  const index = project ? join(project, "wiki", "index.md") : undefined;

  return index && existsSync(index) ? index : undefined;
}

/** A title as a file name: no folder separators or characters a vault on another system refuses. */
const fileName = (issue: string, title: string) =>
  `${issue} - ${title
    .replace(/[/\\:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()}.md`;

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
 * Writes the task's note when the repo has a vault, through the scanner: a finding stops the note, never
 * the close. A note already there is never written again.
 */
export function writeNote(
  dir: string,
  task: TaskState,
  cwd: string,
  home: string,
  prUrl?: string,
): { note: string; written: boolean; warning?: string } | { note: "none" } | { note: "not written"; findings: string[] } {
  const project = vaultProject(cwd);

  if (!project) return { note: "none" };

  const file = notePath(project, task);

  if (existsSync(file)) return { note: file, written: false };

  const text = noteText(dir, task, prUrl);
  const { findings, warning } = scan(text, cwd, home, "the task note");

  if (findings.length > 0) return { note: "not written", findings: findings.map((f) => `${f.kind} in ${f.where}`) };

  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { flag: "wx", mode: 0o600 });

  return { note: file, written: true, ...(warning ? { warning } : {}) };
}
