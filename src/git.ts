import { spawnSync } from "node:child_process";

export interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}

/** Runs git and returns its output untouched (for -z output, where spaces belong to names); never throws. */
export function gitRaw(cwd: string, ...args: string[]): GitResult {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });

  if (r.error) return { ok: false, out: "", err: r.error.message };

  return { ok: r.status === 0, out: r.stdout, err: r.stderr.trim() };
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
