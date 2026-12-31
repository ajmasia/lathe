/** A repo's base branch as git itself has it recorded, with no setting of a team's: where the shared settings are read from. */
import { git } from "./git.ts";

export const hasRef = (cwd: string, ref: string) => git(cwd, "show-ref", "--verify", "--quiet", ref).ok;

/** `origin/main` as `main` when it names the remote branch and no local branch is called that. */
export function branchName(cwd: string, name: string): string {
  const rest = name.startsWith("origin/") ? name.slice("origin/".length) : undefined;

  if (rest && !hasRef(cwd, `refs/heads/${name}`) && hasRef(cwd, `refs/remotes/origin/${rest}`)) return rest;

  return name;
}

/** The default branch git recorded for origin. */
export function originHead(cwd: string): string | undefined {
  // Full ref names: --short turns them ambiguous when a branch or tag shares the name.
  const head = git(cwd, "symbolic-ref", "-q", "refs/remotes/origin/HEAD");

  return head.ok && head.out.startsWith("refs/remotes/origin/") ? head.out.slice("refs/remotes/origin/".length) : undefined;
}

/** `main` or `master`, whichever the repo has. */
export const usualName = (cwd: string): string | undefined =>
  ["main", "master"].find((n) => hasRef(cwd, `refs/remotes/origin/${n}`) || hasRef(cwd, `refs/heads/${n}`));

/**
 * Whether git takes `name` as a branch's name, as it is written (`@{-1}` names another), and a shell reads nothing in it
 * as code: git allows `x;y` and `$(z)`, and a branch named by others ends up in commands lathe suggests.
 */
export const isBranch = (cwd: string, name: string) =>
  /^[\p{L}\p{N}_./@+#=,%-]+$/u.test(name) && git(cwd, "check-ref-format", "--branch", name).out === name;
