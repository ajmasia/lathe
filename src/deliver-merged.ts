import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, join } from "node:path";
import { git, gitRaw } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { act, type Result } from "./output.ts";
import { mergedDir } from "./paths.ts";
import { quoted } from "./publish.ts";
import { appendEvent, type TaskState } from "./task.ts";
import { runSuite, testCommandOf, type TestRun } from "./testrun.ts";
import { runSetup } from "./worktree-setup.ts";

/** A run of the repo's test command on a branch merged with its base: `head` and `base` are the two commits merged. */
interface MergedRun extends TestRun {
  base: string;
}

/** What the preview says of a branch behind its base: how far, and the green run on the two merged. */
export interface Tested {
  base: string;
  behind: number;
  passed: true;
  summary: string;
  /** The run was recorded before, for the same branch, base and command. */
  reused: boolean;
}

/** A refusal; or what was tested, nothing when the branch is up to date with its base. */
type Merged = { refused: Result; tested?: undefined; warning?: undefined } | { refused?: undefined; tested?: Tested; warning?: string };

/** The merge is lathe's own: no hook of the repo's runs, nothing is signed, and no recorded resolution hides a conflict. */
const MERGE_CONFIG = [
  `core.hooksPath=${devNull}`,
  "user.name=lathe",
  "user.email=lathe@localhost",
  "commit.gpgsign=false",
  "merge.verifySignatures=false",
  "rerere.enabled=false",
].flatMap((c) => ["-c", c]);

const runFile = (dir: string) => join(dir, "merged-run.json");

const commits = (n: number) => `${n} commit${n === 1 ? "" : "s"}`;

/** What the preview's reader is asked to say of the merged run. */
export const mergedAsk = (t: Tested) =>
  `; and say that the branch is ${commits(t.behind)} behind ${t.base} and passes its tests merged with it (mergedWithBase)`;

/**
 * Tests a branch behind its base merged with it (#171), in a throwaway checkout outside the repo that is removed
 * whatever the result. `base` is the last commit the forge gives the base, already here.
 */
export function testMerged(cwd: string, dir: string, task: TaskState, on: { head: string; name: string; tip: string }): Merged {
  const count = git(cwd, "rev-list", "--count", `${on.head}..${on.tip}`);
  const again = `lth pr create ${quoted(task.issue)}`;

  if (!count.ok)
    return { refused: act(`git cannot say how far ${task.branch} is behind ${on.name}: ${count.err}`, `fetch it, then ${again}`) };

  const behind = Number(count.out);

  if (behind === 0) return {};

  const command = testCommandOf(cwd);
  const recorded = readRun(dir);

  if (recorded?.head === on.head && recorded.base === on.tip && recorded.command === command && recorded.exit === 0)
    return { tested: { base: on.name, behind, passed: true, summary: recorded.summary, reused: true } };

  const where = `${task.branch} is ${commits(behind)} behind ${on.name}`;
  const root = mergedDir(repoIdentity(cwd).id);
  const path = join(root, `${task.issue}.${process.pid}`);

  removeStale(cwd, root);

  let result: Merged;
  let left: string | undefined;

  try {
    result = inCheckout();
  } finally {
    left = remove(cwd, path);
  }

  if (left === undefined) return result;

  if (result.refused) return { refused: { ...result.refused, error: `${result.refused.error}; ${left}` } as Result };

  return { ...result, warning: [result.warning, left].filter(Boolean).join(" ") };

  function inCheckout(): Merged {
    const refused = checkoutMerged(cwd, path, on, where, task);

    if (refused) return { refused };

    if (command === undefined) {
      return {
        warning: `WARNING: ${where}, and the repo has no test command (commands.test): it merges cleanly, but was not tested merged.`,
      };
    }

    const log = join(dir, "merged-setup.log");
    const prepared = runSetup(repoIdentity(cwd).id, path, log, task.port);

    if (prepared?.why !== undefined) {
      return {
        refused: act(
          `${where}, and the checkout to test them merged could not be prepared: worktree.setup ${prepared.why}`,
          `read ${log}, fix what it says, then ${again}`,
          { setup: prepared.setup },
        ),
      };
    }

    // Tests on files the setup rewrote would say nothing of the two merged.
    const rewritten = git(path, "diff", "--name-only", "HEAD").out;

    if (rewritten !== "") {
      return {
        refused: act(
          `${where}, and worktree.setup changed tracked files in the checkout to test them merged (${rewritten.split("\n").join(", ")})`,
          `use a setup that leaves them as they are (npm ci, not npm install), then ${again}`,
        ),
      };
    }

    const { run, problem, hint } = runSuite(path, command, again);

    if (!run) return { refused: act(`${where}; merged with it, ${problem}`, hint) };

    const record: MergedRun = { ...run, head: on.head, base: on.tip };

    writeFileSync(runFile(dir), JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
    appendEvent(dir, { event: "tested-merged", head: on.head, base: on.tip, exit: run.exit });

    if (run.exit !== 0) {
      return {
        refused: act(
          `${where}, and the tests fail on the two merged (exit ${run.exit})`,
          rebaseHint(on.name, task, "fix what fails there"),
          {
            behind,
            ...record,
          },
        ),
      };
    }

    return { tested: { base: on.name, behind, passed: true, summary: run.summary, reused: false } };
  }
}

/** The next step of a branch that does not go on top of its base: nothing is rebased without the user's yes. */
const rebaseHint = (base: string, task: TaskState, then: string) =>
  `show the user; with their yes, rebase ${task.branch} onto ${base} and ${then}, then the lenses and the judge on the new commit, lth work push ${quoted(task.issue)} --force and lth pr create again`;

/** Checks the branch out at `path` and merges the base into it; the refusal when it cannot be. */
function checkoutMerged(
  cwd: string,
  path: string,
  on: { head: string; name: string; tip: string },
  where: string,
  task: TaskState,
): Result | undefined {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

  const added = git(cwd, ...MERGE_CONFIG, "worktree", "add", "--quiet", "--detach", path, on.head);

  if (!added.ok)
    return act(`${where}, and the checkout to test them merged could not be made: ${added.err}`, "fix what git says, then run it again");

  const merge = git(path, ...MERGE_CONFIG, "merge", "--quiet", "--no-ff", "--no-edit", "-m", `Merge ${on.name}`, on.tip);

  if (merge.ok) return undefined;

  const conflicts = gitRaw(path, "diff", "--name-only", "--diff-filter=U", "-z").out.split("\0").filter(Boolean);

  if (conflicts.length > 0) {
    return act(`${where} and conflicts with it in ${conflicts.join(", ")}`, rebaseHint(on.name, task, "resolve the conflict"), {
      conflicts,
    });
  }

  return act(`${where}, and git could not merge the two: ${merge.err || merge.out}`, "fix what git says, then run it again");
}

/** The merged run recorded last; one that cannot be read is none, so the tests run again. */
function readRun(dir: string): MergedRun | undefined {
  try {
    return JSON.parse(readFileSync(runFile(dir), "utf8")) as MergedRun;
  } catch {
    return undefined;
  }
}

/** Removes the throwaway checkout and git's note of it; what to tell the user when something of it stays. */
function remove(cwd: string, path: string): string | undefined {
  git(cwd, "worktree", "remove", "--force", path);

  try {
    // What git leaves: files its own removal could not take, or a folder it never registered.
    rmSync(path, { recursive: true, force: true });
    rmdirSync(dirname(path));
  } catch {
    // Said below when the checkout stays; the folder they share stays while another run uses it.
  }

  git(cwd, "worktree", "prune");

  return existsSync(path) ? `WARNING: the throwaway checkout ${path} could not be removed: delete it by hand.` : undefined;
}

/** Removes the checkouts any task's stopped run left in this repo: each is named by its process, gone by now. */
function removeStale(cwd: string, root: string): void {
  if (!existsSync(root)) return;

  for (const name of readdirSync(root)) {
    const pid = /\.(\d+)$/.exec(name)?.[1];

    if (pid !== undefined && !running(Number(pid))) remove(cwd, join(root, name));
  }
}

/** Whether another process has this id now. */
function running(pid: number): boolean {
  if (pid === process.pid) return false;

  try {
    process.kill(pid, 0);

    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
