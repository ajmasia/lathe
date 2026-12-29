/** Which files of a repo are its interface (`ui.paths`, ADR 0034), and whether a task's change touches them. */
import { getValue, readRepoConfig } from "./config.ts";
import { repoIdentity } from "./identity.ts";
import { LthError } from "./output.ts";
import { changedFilesAt, globMatch, globsOf, type GlobsChanged, heldGlobs } from "./risk.ts";
import type { TaskState } from "./task.ts";

/** The interface where the repo sets no `ui.paths`: components, markup, styles and templates. */
const DEFAULT_PATHS = ["**/components/**", "**/*.{tsx,jsx,vue,svelte}", "**/*.{css,scss}", "**/*.html", "**/templates/**"];

/** The repo's interface as globs: its `ui.paths`, or the default set. */
export function uiPaths(cwd: string): string[] {
  const own = globsOf(getValue(readRepoConfig(repoIdentity(cwd).id), "ui.paths"));

  return own.length > 0 ? own : DEFAULT_PATHS;
}

/** The interface a task is held to (ADR 0039), as `heldTier2` holds the sensitive paths: narrowing it mid-task drops no lens. */
export const heldUi = (task: { uiPaths?: string[] }, cwd: string) => heldGlobs(task.uiPaths, uiPaths(cwd));

/** Said plainly in the review's plan and any preview: a ui.paths changed during the task. */
export const uiPathsWarning = ({ atStart, now }: GlobsChanged) =>
  `WARNING: ui.paths changed during this task, from "${atStart.join(", ")}" to "${now.join(", ")}"; the ui lens is held to both.`;

/** The files among these that are interface. */
export const uiFiles = (files: string[], paths = DEFAULT_PATHS): string[] => files.filter((f) => paths.some((g) => globMatch(f, g)));

/** Whether the task's committed change touches the interface, and with which files; or why that cannot be told. */
export function uiChange(cwd: string, task: TaskState): { ui: { touched: boolean; files: string[] } } | { uiProblem: string } {
  try {
    const files = uiFiles(changedFilesAt(cwd, task.branch, task.base), heldUi(task, cwd).globs);

    return { ui: { touched: files.length > 0, files } };
  } catch (e) {
    if (e instanceof LthError) return { uiProblem: e.message };

    throw e;
  }
}

/** Why `lth config set` refuses a ui setting, or undefined for one it takes and for any other key. */
export function uiSetProblem(user: boolean, key: string): string | undefined {
  if (key !== "ui" && !key.startsWith("ui.")) return undefined;

  if (key !== "ui.paths") return `${key} is not a setting lathe reads: set ui.paths itself`;

  return user ? "ui.paths is a repo setting only: one on this machine would never be read" : undefined;
}
