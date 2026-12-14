import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "./git.ts";
import { LthError } from "./output.ts";

export interface RepoIdentity {
  /** `host/owner/repo` from the remote, or `root/<sha>` from the root commit. */
  id: string;
  source: "remote" | "root-commit";
  /** The top of the working tree lathe was called from. */
  root: string;
}

/**
 * A remote URL as `host/path`, without user, credentials, port or `.git`.
 * Undefined for remotes with no host (local paths, file URLs) or with dot or empty segments.
 */
export function normaliseRemote(url: string): string | undefined {
  let host: string;
  let path: string;
  const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(url);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    if (parsed.protocol === "file:" || !parsed.hostname) return undefined;
    host = parsed.hostname;
    // The raw path, not parsed.pathname: URL resolves `..` away, hiding it.
    path = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "").replace(/[?#].*$/, "");
    try {
      path = decodeURIComponent(path);
    } catch {
      return undefined;
    }
  } else if (scp && !url.startsWith("/") && !url.startsWith(".")) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    return undefined;
  }
  if (host === "" || host.startsWith(".")) return undefined;
  const segments = path.replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter((s) => s !== "");
  if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) return undefined;
  return [host.toLowerCase(), ...segments].join("/");
}

function remoteUrl(cwd: string): string | undefined {
  const origin = git(cwd, "remote", "get-url", "origin");
  if (origin.ok && origin.out) return origin.out;
  const first = git(cwd, "remote").out.split("\n").filter(Boolean)[0];
  if (!first) return undefined;
  const url = git(cwd, "remote", "get-url", first);
  return url.ok ? url.out : undefined;
}

/** The main worktree's top: the first entry git lists. */
function mainWorktree(cwd: string): string | undefined {
  return /^worktree (.+)$/m.exec(git(cwd, "worktree", "list", "--porcelain").out)?.[1];
}

/** A local remote (a path or a file URL) as the directory it points to, resolved from `cwd`. */
function localRemoteDir(url: string, cwd: string): string | undefined {
  let path = url;
  if (/^file:\/\//i.test(url)) {
    try {
      path = fileURLToPath(url);
    } catch {
      return undefined;
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^[^/]+:/.test(url)) {
    return undefined;
  }
  // A relative remote resolves from the main worktree's top: the same for the cwd's subdirectories
  // and for linked worktrees at any depth.
  return resolve(mainWorktree(cwd) ?? cwd, path);
}

/**
 * The id from the repo's remote. A local remote (a clone of a local clone) is followed to the repo it
 * points to, so clones share the id of the repo they came from; loops and long chains stop.
 */
function idFromRemote(cwd: string, seen = new Set<string>()): string | undefined {
  const url = remoteUrl(cwd);
  if (!url) return undefined;
  const fromUrl = normaliseRemote(url);
  if (fromUrl) return fromUrl;
  const dir = localRemoteDir(url, cwd);
  if (!dir || seen.has(dir) || seen.size >= 8) return undefined;
  const top = git(dir, "rev-parse", "--absolute-git-dir");
  if (!top.ok) return undefined;
  seen.add(dir);
  seen.add(top.out);
  return idFromRemote(dir, seen);
}

/**
 * The root commit reached by first parents from the main worktree's HEAD, so linked worktrees on other
 * branches agree, and merging an unrelated history (a second parent) does not change it.
 */
function rootCommit(cwd: string): string | undefined {
  for (const dir of [mainWorktree(cwd), cwd]) {
    if (!dir) continue;
    const roots = git(dir, "rev-list", "--first-parent", "--max-parents=0", "HEAD");
    const first = roots.ok ? roots.out.split("\n").filter(Boolean)[0] : undefined;
    if (first) return first;
  }
  return undefined;
}

/** The identity of the repo containing `cwd` (ADR 0002). */
export function repoIdentity(cwd: string): RepoIdentity {
  const top = git(cwd, "rev-parse", "--show-toplevel");
  if (!top.ok) throw new LthError("not inside a git repository", "run lth from inside a git repository");
  const root = top.out;

  const fromRemote = idFromRemote(cwd, new Set([resolve(root), git(cwd, "rev-parse", "--absolute-git-dir").out]));
  if (fromRemote) return { id: fromRemote, source: "remote", root };

  if (git(cwd, "rev-parse", "--is-shallow-repository").out === "true") {
    throw new LthError(
      "this is a shallow clone with no remote that gives an id: its first commit is not the repo's",
      "fetch the whole history (git fetch --unshallow) or add a remote with a host, then run lth again",
    );
  }
  const first = rootCommit(cwd);
  if (!first) {
    throw new LthError(
      "this repository has no remote with a host and no commit yet",
      "add a remote (git remote add origin <url>) or make a first commit, then run lth again",
    );
  }
  return { id: `root/${first}`, source: "root-commit", root };
}
