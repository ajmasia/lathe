import { spawnSync } from "node:child_process";
import { getValue, readRepoConfig } from "./config.ts";
import { git, gitRaw, mainWorktree } from "./git.ts";
import { repoIdentity } from "./identity.ts";
import { LthError } from "./output.ts";

export interface GitFacts {
  /** The top of the working tree lathe was called from, as it is on disk. */
  root: string;
  /** The main worktree's top: the repo's own checkout, also from a linked worktree. */
  mainWorktree: string;
  /** The current branch, or null on a detached HEAD. */
  branch: string | null;
  base: string;
  baseSource: "option" | "config" | "origin/HEAD" | "remote" | "local";
  /** The commit a branch is measured from: its merge base with the remote base when there is one. */
  mergeBase: string | null;
  /** Files changed since the merge base, unquoted, as git stores their names. */
  changed: string[];
}

/** What the remote says its default branch is; never asks for credentials, gives up after 5 s. */
function remoteDefault(cwd: string): string | undefined {
  const r = spawnSync("git", ["-c", "core.sshCommand=ssh -o BatchMode=yes -o ConnectTimeout=5", "ls-remote", "--symref", "origin", "HEAD"], {
    cwd,
    encoding: "utf8",
    timeout: 8_000,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" },
  });
  if (r.status !== 0) return undefined;
  return /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(r.stdout)?.[1];
}

const hasRef = (cwd: string, ref: string) => git(cwd, "show-ref", "--verify", "--quiet", ref).ok;

function resolveBase(cwd: string, option: string | undefined): Pick<GitFacts, "base" | "baseSource"> {
  if (option) return { base: option, baseSource: "option" };
  const configured = getValue(readRepoConfig(repoIdentity(cwd).id), "git.base");
  if (typeof configured === "string" && configured !== "") return { base: configured, baseSource: "config" };
  const head = git(cwd, "symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD");
  if (head.ok && head.out.startsWith("origin/")) return { base: head.out.slice("origin/".length), baseSource: "origin/HEAD" };
  const reported = git(cwd, "remote").out.split("\n").includes("origin") ? remoteDefault(cwd) : undefined;
  if (reported) return { base: reported, baseSource: "remote" };
  for (const name of ["main", "master"]) {
    if (hasRef(cwd, `refs/remotes/origin/${name}`) || hasRef(cwd, `refs/heads/${name}`)) return { base: name, baseSource: "local" };
  }
  throw new LthError("no base branch found", "set it with lth config set git.base <branch>, or pass --base <branch>");
}

/** The git facts of the repo containing `cwd`, the same from any subdirectory or worktree. */
export function gitFacts(cwd: string, baseOption?: string): GitFacts {
  const top = git(cwd, "rev-parse", "--show-toplevel");
  if (!top.ok) throw new LthError("not inside a git repository", "run lth from inside a git repository");
  const root = top.out;
  const branch = git(cwd, "symbolic-ref", "--short", "-q", "HEAD");
  const { base, baseSource } = resolveBase(cwd, baseOption);
  // The remote-tracking base first: a stale local base would count the base's new commits as ours.
  const ref = [`refs/remotes/origin/${base}`, `refs/heads/${base}`].find((r) => hasRef(cwd, r));
  const mb = ref ? git(cwd, "merge-base", "HEAD", ref) : undefined;
  const mergeBase = mb?.ok ? mb.out : null;
  const changed = mergeBase ? gitRaw(root, "diff", "--name-only", "-z", mergeBase, "HEAD").out.split("\0").filter(Boolean) : [];
  return { root, mainWorktree: mainWorktree(cwd) ?? root, branch: branch.ok ? branch.out : null, base, baseSource, mergeBase, changed };
}
