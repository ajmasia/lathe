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
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(url);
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

/** The identity of the repo containing `cwd` (ADR 0002). */
export function repoIdentity(cwd: string): RepoIdentity {
  const top = git(cwd, "rev-parse", "--show-toplevel");
  if (!top.ok) throw new LthError("not inside a git repository", "run lth from inside a git repository");
  const root = top.out;

  const url = remoteUrl(cwd);
  const fromRemote = url ? normaliseRemote(url) : undefined;
  if (fromRemote) return { id: fromRemote, source: "remote", root };

  const roots = git(cwd, "rev-list", "--max-parents=0", "HEAD");
  const first = roots.ok ? roots.out.split("\n").filter(Boolean).sort()[0] : undefined;
  if (!first) {
    throw new LthError(
      "this repository has no remote with a host and no commit yet",
      "add a remote (git remote add origin <url>) or make a first commit, then run lth again",
    );
  }
  return { id: `root/${first}`, source: "root-commit", root };
}
