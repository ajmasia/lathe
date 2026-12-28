import { spawnSync } from "node:child_process";
import { getValue, readRepoConfig } from "./config.ts";
import { chomp, git, gitRaw, mainWorktree } from "./git.ts";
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
  /** The commit a branch is measured from: its newest merge base with the local or remote base. */
  mergeBase: string;
  /** Files changed since the merge base, unquoted, as git stores their names. */
  changed: string[];
}

/** What the remote says its default branch is; never asks for credentials, gives up after 5 s. */
function remoteDefault(cwd: string): string | undefined {
  // The ssh git would pick (GIT_SSH_COMMAND, then the repo's core.sshCommand, then GIT_SSH), with batch
  // mode after it; exported as GIT_SSH_COMMAND, which wins over everything else.
  const own =
    process.env.GIT_SSH_COMMAND ||
    git(cwd, "config", "--get", "core.sshCommand").out ||
    (process.env.GIT_SSH ? `'${process.env.GIT_SSH.replaceAll("'", "'\\''")}'` : "ssh");
  const ssh = `${own} -o BatchMode=yes -o ConnectTimeout=5`;
  // An HTTP remote that accepts and stalls: curl gives up by itself, so no helper outlives the kill below.
  const http = ["-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=5"];
  const r = spawnSync("git", [...http, "ls-remote", "--symref", "origin", "HEAD"], {
    cwd,
    encoding: "utf8",
    timeout: 8_000,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      ...process.env,
      GIT_SSH_COMMAND: ssh,
      GIT_HTTP_LOW_SPEED_LIMIT: "1",
      GIT_HTTP_LOW_SPEED_TIME: "5",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
    },
  });

  if (r.status !== 0) return undefined;

  return /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(r.stdout)?.[1];
}

const hasRef = (cwd: string, ref: string) => git(cwd, "show-ref", "--verify", "--quiet", ref).ok;

/** `origin/main` as `main` when it names the remote branch and no local branch is called that. */
function branchName(cwd: string, name: string): string {
  const rest = name.startsWith("origin/") ? name.slice("origin/".length) : undefined;

  if (rest && !hasRef(cwd, `refs/heads/${name}`) && hasRef(cwd, `refs/remotes/origin/${rest}`)) return rest;

  return name;
}

type Base = Pick<GitFacts, "base" | "baseSource">;

/** The base the repo's config names, or else the default branch git recorded for origin. */
function recordedBase(cwd: string): Base | undefined {
  const configured = getValue(readRepoConfig(repoIdentity(cwd).id), "git.base");

  if (typeof configured === "string" && configured !== "") return { base: branchName(cwd, configured), baseSource: "config" };

  // Full ref names: --short turns them ambiguous when a branch or tag shares the name.
  const head = git(cwd, "symbolic-ref", "-q", "refs/remotes/origin/HEAD");

  if (head.ok && head.out.startsWith("refs/remotes/origin/")) {
    return { base: head.out.slice("refs/remotes/origin/".length), baseSource: "origin/HEAD" };
  }

  return undefined;
}

/** `main` or `master`, whichever the repo has. */
function usualBase(cwd: string): Base | undefined {
  const name = ["main", "master"].find((n) => hasRef(cwd, `refs/remotes/origin/${n}`) || hasRef(cwd, `refs/heads/${n}`));

  return name === undefined ? undefined : { base: name, baseSource: "local" };
}

function resolveBase(cwd: string, option: string | undefined): Base {
  if (option) return { base: branchName(cwd, option), baseSource: "option" };

  const recorded = recordedBase(cwd);

  if (recorded) return recorded;

  const reported = git(cwd, "remote").out.split("\n").includes("origin") ? remoteDefault(cwd) : undefined;

  if (reported) return { base: reported, baseSource: "remote" };

  const usual = usualBase(cwd);

  if (usual) return usual;

  throw new LthError("no base branch found", "set it with lth config set git.base <branch>, or pass --base <branch>");
}

/** The base branch as `gitFacts` resolves it, but without asking the remote: for the hook, which must answer at once. */
export const localBase = (cwd: string): string | undefined => (recordedBase(cwd) ?? usualBase(cwd))?.base;

/**
 * The merge base with the base, local or remote-tracking, whichever is newer: the remote one when the
 * local base is stale, the local one when it holds commits not pushed yet (a stacked branch).
 */
function newestMergeBase(cwd: string, base: string): string | undefined {
  const bases = [`refs/remotes/origin/${base}`, `refs/heads/${base}`]
    .filter((r) => hasRef(cwd, r))
    .map((r) => git(cwd, "merge-base", "HEAD", r))
    .filter((r) => r.ok)
    .map((r) => r.out);

  return bases.reduce<string | undefined>((newest, mb) => {
    if (!newest) return mb;

    return git(cwd, "merge-base", "--is-ancestor", newest, mb).ok ? mb : newest;
  }, undefined);
}

/** The git facts of the repo containing `cwd`, the same from any subdirectory or worktree. */
export function gitFacts(cwd: string, baseOption?: string): GitFacts {
  const top = gitRaw(cwd, "rev-parse", "--show-toplevel");

  if (!top.ok) throw new LthError("not inside a git repository", "run lth from inside a git repository");

  const root = chomp(top.out);
  const head = git(cwd, "symbolic-ref", "-q", "HEAD");
  const branch = head.ok && head.out.startsWith("refs/heads/") ? head.out.slice("refs/heads/".length) : null;
  const { base, baseSource } = resolveBase(cwd, baseOption);
  const mergeBase = newestMergeBase(cwd, base);

  if (!mergeBase) {
    throw new LthError(
      `no branch ${base} to measure from, locally or in origin`,
      `fetch it (git fetch origin ${base}), or name another base with --base <branch>`,
      3,
    );
  }

  const changed = gitRaw(root, "diff", "--name-only", "-z", mergeBase, "HEAD").out.split("\0").filter(Boolean);

  return { root, mainWorktree: mainWorktree(cwd) ?? root, branch, base, baseSource, mergeBase, changed };
}
