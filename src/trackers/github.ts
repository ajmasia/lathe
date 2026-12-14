import { spawnSync } from "node:child_process";
import type { RawComment, RawIssue, Tracker } from "../contract.ts";
import { LthError } from "../output.ts";

interface Options {
  /** The GitHub host, `github.com` or an Enterprise server. */
  host: string;
  /** `owner/name`. */
  repo: string;
  env?: NodeJS.ProcessEnv;
}

const firstLine = (s: string) => s.trim().split("\n")[0] ?? "";

/**
 * GitHub on the tracker contract, through `gh` and the login it already has (ADR 0004): no token of
 * lathe's own. Every call names the host, so the remote's host is the one asked.
 */
export function githubTracker({ host, repo, env = process.env }: Options): Tracker {
  let viewer: string | undefined;

  const gh = (args: string[], input?: string): unknown => {
    const r = spawnSync("gh", ["api", "--hostname", host, ...args], {
      env,
      input,
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 256 * 1024 * 1024,
    });

    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw new LthError("gh is not installed", "install GitHub's gh, log in with gh auth login, then run lth again");
    }

    if (r.error) throw new LthError(`gh did not answer: ${r.error.message}`, "check the network and gh auth status, then run lth again");

    if (r.status === 4 || /gh auth login/.test(r.stderr)) {
      throw new LthError(`gh is not logged in to ${host}`, `run gh auth login --hostname ${host}, then run lth again`);
    }

    if (r.status !== 0) {
      if (/HTTP 404/.test(r.stderr)) throw new LthError("not found on GitHub", "check the number and the repo's remote", 3);

      throw new LthError(`gh failed: ${firstLine(r.stderr)}`, "check gh auth status and the repo's remote, then run lth again");
    }

    return JSON.parse(r.stdout);
  };

  const number = (id: string) => {
    if (!/^[1-9]\d*$/.test(id)) throw new LthError(`not an issue number: ${id}`, "give the issue's number, as in lth issue 6");

    return id;
  };

  return {
    name: "github",
    readOnly: false,

    viewer() {
      viewer ??= String((gh(["user"]) as { login: unknown }).login);

      return viewer;
    },

    fetchIssue(id) {
      const n = number(id);
      let raw: Record<string, unknown>;
      let pages: Record<string, unknown>[][];

      try {
        raw = gh([`repos/${repo}/issues/${n}`]) as Record<string, unknown>;
        pages = gh(["--paginate", "--slurp", `repos/${repo}/issues/${n}/comments?per_page=100`]) as Record<string, unknown>[][];
      } catch (e) {
        if (e instanceof LthError && e.code === 3)
          throw new LthError(`issue ${n} not found in ${repo}`, "check the number and the repo's remote", 3);

        throw e;
      }

      const login = (u: unknown) => String((u as { login?: unknown } | null)?.login ?? "ghost");
      const comments: RawComment[] = pages.flat().map((c) => ({
        id: String(c.id),
        author: login(c.user),
        body: String(c.body ?? ""),
        createdAt: String(c.created_at),
      }));
      const labels = (raw.labels as unknown[]).map((l) => (typeof l === "string" ? l : String((l as { name: unknown }).name)));

      const issue: RawIssue = {
        id: String(raw.number),
        title: String(raw.title),
        url: String(raw.html_url),
        state: raw.state === "closed" ? "closed" : "open",
        author: login(raw.user),
        body: String(raw.body ?? ""),
        labels,
        comments,
      };

      return issue;
    },

    comment(id, body) {
      const n = number(id);
      let posted: { html_url: unknown };

      try {
        posted = gh(["-X", "POST", `repos/${repo}/issues/${n}/comments`, "--input", "-"], JSON.stringify({ body })) as {
          html_url: unknown;
        };
      } catch (e) {
        if (!(e instanceof LthError)) throw e;

        // A timeout, a lost answer or an unknown failure may come after GitHub accepted the comment;
        // a missing login, a missing gh or a 404 keep their own hints.
        if (!/^gh (did not answer|failed)/.test(e.message)) throw e;

        throw new LthError(e.message, `look at issue ${n} before running it again: GitHub may have posted it`, e.code);
      }

      return { url: String(posted.html_url) };
    },

    visibility() {
      try {
        const v = (gh([`repos/${repo}`]) as { visibility?: unknown }).visibility;

        // An internal repo is read by the whole enterprise: another audience, like a public one.
        return v === "private" ? "private" : v === "public" || v === "internal" ? "public" : "unknown";
      } catch {
        return "unknown";
      }
    },

    /** GitHub has no status field: the `status/*` labels are the status, one at a time. */
    setStatus(id, status) {
      const n = number(id);

      if (!/^[a-z0-9-]+$/.test(status)) throw new LthError(`not a status: ${status}`, "use a status such as in-progress");

      const label = `status/${status}`;
      const pages = gh(["--paginate", "--slurp", `repos/${repo}/issues/${n}/labels?per_page=100`]) as { name: unknown }[][];
      const current = pages.flat().map((l) => String(l.name));

      for (const old of current) {
        if (old.startsWith("status/") && old !== label) gh(["-X", "DELETE", `repos/${repo}/issues/${n}/labels/${encodeURIComponent(old)}`]);
      }

      if (!current.includes(label))
        gh(["-X", "POST", `repos/${repo}/issues/${n}/labels`, "--input", "-"], JSON.stringify({ labels: [label] }));
    },
  };
}
