/** The review's lenses: which there are, the ones a change asks for, and the base they read it from. */
import type { Forge } from "./contract.ts";
import { git } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { LthError } from "./output.ts";
import { changedFiles, heldTier2, riskOf } from "./risk.ts";
import { taskOfBranch, type TaskState } from "./task.ts";
import { heldUi, uiFiles } from "./ui.ts";

/** The review's lenses: defects in the code, in its security (ADR 0013), and in what the user sees (ADR 0039). */
export const LENSES = ["code", "security", "ui"] as const;

export type Lens = (typeof LENSES)[number];

export const isLens = (s: string): s is Lens => (LENSES as readonly string[]).includes(s);

/**
 * The lenses each risk tier asks for (#137), computed and never chosen: none for documentation only,
 * code for tier 1, code and security for tier 2. The judge runs whatever the tier.
 */
export const TIER_LENSES: Record<0 | 1 | 2, readonly Lens[]> = { 0: [], 1: ["code"], 2: ["code", "security"] };

/**
 * The lenses a change asks for: its tier's, or every tier's when the tier is not to be trusted (`undefined`), and
 * `ui` when it touches the interface the task is held to, whatever the tier (ADR 0039).
 */
export function lensesFor(tier: 0 | 1 | 2 | undefined, files: string[], task: TaskState, cwd: string): readonly Lens[] {
  const touched = uiFiles(files, heldUi(task, cwd).globs).length > 0;

  return [...TIER_LENSES[tier ?? 2], ...(touched ? (["ui"] as const) : [])];
}

/**
 * The tier a task's change estimates from this checkout's history, why, and the files it changes, under the
 * sensitive paths the task is held to. Only an estimate to guide the build: `lth pr create` takes the tier from
 * the files the forge says the pull request changes.
 */
function tierOf(checkout: string, task: TaskState): { tier: 0 | 1 | 2; why: string; files: string[] } {
  const files = changedFiles(checkout, task.base);
  const { tier, why } = riskOf(files, heldTier2(task, checkout).globs);

  return { tier, why, files };
}

/**
 * The lenses `lth review` and `lth work report` ask for, as the pull request's gate will (C10-1): the tier's when
 * the forge names its base, else every tier's, since the gate lowers no lens without it. Whether the forge can list the
 * files is known only once pushed.
 */
export function lensPlan(
  forge: Forge | undefined,
  checkout: string,
  task: TaskState,
): { tier: 0 | 1 | 2; why: string; lenses: readonly Lens[]; fetch?: string } {
  const { files, ...risk } = tierOf(checkout, task);
  const estimate = { ...risk, lenses: lensesFor(risk.tier, files, task, checkout) };
  let fetch: string | undefined;
  const named = (() => {
    try {
      return reviewBase(forge, checkout, task).forge;
    } catch (e) {
      // The forge's base is not here: the lenses refuse until it is fetched (C14-1).
      if (e instanceof LthError && e.hint.startsWith("fetch ")) fetch = e.hint.replace(/, then run it again$/, "");

      return false;
    }
  })();

  if (named) return estimate;

  if (fetch) return { ...estimate, fetch };

  if (risk.tier === 2) return estimate;

  return {
    ...estimate,
    why: `${estimate.why}; the forge did not say its base, so the pull request's gate asks for the lenses of every tier`,
    lenses: lensesFor(undefined, files, task, checkout),
  };
}

/** What `lth review` and `lth work report` say of their tier: it guides the build, the pull request's gate decides. */
export const ESTIMATE =
  "an estimate from this checkout's history, to guide the build: lth pr create takes the tier from the files the forge says the pull request changes";

/** How each lens a tier asks for is said in a hint: the commands, or that none is needed. */
export const lensCommands = (issue: string, lenses: readonly Lens[]) =>
  lenses.length > 0 ? lenses.map((l) => `lth review ${issue} --lens ${l}`).join(", ") : "no lens";

/**
 * The base the pull request has, or will open against, as the gate takes it: its open pull request's, a merged
 * parent task's own (only when the base is a task's branch, as `stackedOn`: C13-1), else the task's.
 */
function prBaseOf(forge: Forge | undefined, checkout: string, task: TaskState): string {
  try {
    const pull = forge?.pullRequest(task.branch);

    if (pull?.state === "open") return pull.base;

    if (!taskOfBranch(repoIdentity(checkout).id, task.base)) return task.base;

    const parent = forge?.pullRequest(task.base);

    return parent?.state === "merged" ? parent.base : task.base;
  } catch {
    return task.base;
  }
}

/**
 * The commit the lenses diff from, as the pull request's gate counts the change (S7-1): the base's last commit
 * as the forge has it, by its full id, asked with HEAD or, before a push, with the local base's commit, which
 * the forge knows only when it is its own. With no forge answer, or that commit not here, the local base: an
 * estimate, and said so.
 */
export function reviewBase(forge: Forge | undefined, checkout: string, task: TaskState): { commit: string; forge: boolean } {
  const head = git(checkout, "rev-parse", "HEAD").out;
  const base = prBaseOf(forge, checkout, task);
  let sha: string | undefined;

  const local = [`origin/${base}`, base].find((b) => git(checkout, "rev-parse", "--verify", "--quiet", b).ok);
  const localSha = local ? git(checkout, "rev-parse", `${local}^{commit}`).out : undefined;

  try {
    sha = forge?.compare(base, head)?.baseSha ?? (localSha ? forge?.compare(base, localSha)?.baseSha : undefined);
  } catch {
    sha = undefined;
  }

  if (sha && /^[0-9a-f]{40,64}$/.test(sha)) {
    if (git(checkout, "cat-file", "-e", `${sha}^{commit}`).ok) return { commit: sha, forge: true };

    // The forge named its base, and only a fetch is missing: no estimate the gate would refuse (C14-1).
    throw new LthError(`the forge's ${base} is at ${sha.slice(0, 7)}, which is not here`, `fetch ${base}, then run it again`, 3);
  }

  if (!localSha) throw new LthError(`the base ${base} is not here`, "fetch it, then run it again");

  return { commit: localSha, forge: false };
}
