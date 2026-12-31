import { spawnSync } from "node:child_process";
import { devNull } from "node:os";

export interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}

/**
 * Runs git with `input` on its stdin and returns its output as bytes: a name in a tree may be in no encoding. Never throws.
 * Replace refs and grafts are ignored: they would let a checkout show lathe another history than the one it
 * names, and the forge never sees them (S5-1, S6-1).
 */
export function gitBytes(cwd: string, input: Buffer, ...args: string[]): Omit<GitResult, "out"> & { out: Buffer } {
  return gitWith(cwd, {}, input, ...args);
}

/** The same with variables of its own, such as the index a command uses. */
export function gitWith(
  cwd: string,
  vars: Record<string, string>,
  input: Buffer,
  ...args: string[]
): Omit<GitResult, "out"> & { out: Buffer } {
  const env = { ...process.env, ...vars, GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: devNull };
  // Room for a large diff: past Node's 1 MB default the output would be cut and the call fail (#180).
  const r = spawnSync("git", args, { cwd, env, input, maxBuffer: 256 * 1024 * 1024 });

  if (r.error) return { ok: false, out: Buffer.alloc(0), err: r.error.message };

  return { ok: r.status === 0, out: r.stdout, err: r.stderr.toString("utf8").trim() };
}

/** Runs git and returns its output untouched (for -z output, where spaces belong to names); never throws. */
export function gitRaw(cwd: string, ...args: string[]): GitResult {
  const r = gitBytes(cwd, Buffer.alloc(0), ...args);

  return { ...r, out: r.out.toString("utf8") };
}

/** Runs git and returns its trimmed output; never throws. */
export function git(cwd: string, ...args: string[]): GitResult {
  const r = gitRaw(cwd, ...args);

  return { ...r, out: r.out.trim() };
}

/**
 * The main worktree's top, read with -z so non-ASCII and odd paths come as they are. git before 2.36
 * has no -z there: then the line form, which holds any path without a newline in it.
 */
export function mainWorktree(cwd: string): string | undefined {
  const z = gitRaw(cwd, "worktree", "list", "--porcelain", "-z");
  const first = z.ok ? z.out.split("\0")[0] : gitRaw(cwd, "worktree", "list", "--porcelain").out.split("\n")[0];

  return first?.startsWith("worktree ") ? first.slice("worktree ".length) : undefined;
}

/** Output with only its final newline removed: names may end in spaces. */
export const chomp = (s: string): string => s.replace(/\r?\n$/, "");

/**
 * How many commits `branch` holds of its own: in neither `base` nor the forge's copy of it, which a new
 * branch may start from. 0 for a branch that exists neither here nor on the forge's copy; undefined when
 * no base can be found.
 */
export function ownCommits(cwd: string, branch: string, base: string): number | undefined {
  // The local branch, or the forge's copy of it when only that is left (pushed, then removed here).
  const ref = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`].find((r) => git(cwd, "rev-parse", "--verify", "--quiet", r).ok);

  if (ref === undefined) return 0;

  const bases = [base, `origin/${base}`].filter((b) => git(cwd, "rev-parse", "--verify", "--quiet", b).ok);

  if (bases.length === 0) return undefined;

  const own = git(cwd, "rev-list", "--count", ref, "--not", ...bases);

  return own.ok ? Number(own.out) : undefined;
}
