import { spawnSync } from "node:child_process";
import type { CheckRun, Forge, IssueLine, Person, PullRequest, RawComment, RawIssue, ReviewedPull, Tracker } from "../contract.ts";
import { LthError } from "../output.ts";
import { withoutRelativeXdg } from "../paths.ts";
import { linesToRead } from "../relations.ts";
import { ghPrAttach, noGithubAttachments } from "./github-attach.ts";

/** The last merged pull requests with their files and reviews, in one request: REST would take two for each. */
const RECENT_REVIEWS = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        author { login }
        files(first: 100) { nodes { path } }
        reviews(first: 50) { nodes { author { __typename login } } }
      }
    }
  }
}`;

/** Only GraphQL turns a draft ready: REST has no way to. */
const MARK_READY = `mutation($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } }
}`;

interface Options {
  /** The GitHub host, `github.com` or an Enterprise server. */
  host: string;
  /** `owner/name`. */
  repo: string;
  env?: NodeJS.ProcessEnv;
}

const firstLine = (s: string) => s.trim().split("\n")[0] ?? "";

/**
 * A name as one segment of a request's path. `.` and `..` are refused: the URL would resolve them, so
 * removing a label named `..` would become a request on the issue itself.
 */
const segment = (name: string) => {
  if (name === "." || name === "..") throw new LthError(`not a GitHub name: ${name}`, "use a label or branch with another name");

  return encodeURIComponent(name);
};

/**
 * GitHub on the tracker contract, through `gh` and the login it already has (ADR 0004): no token of
 * lathe's own. Every call names the host, so the remote's host is the one asked.
 */
export function githubTracker({ host, repo, env = process.env }: Options): Tracker & Forge {
  // Every path starts with the repo: an owner or name read as . or .. would climb out of it.
  const parts = repo.split("/");

  if (parts.length !== 2 || parts.some((p) => !/^[A-Za-z0-9._-]+$/.test(p) || p === "." || p === ".."))
    throw new LthError(`not a GitHub repo: ${repo}`, "check the repo's remote: it must name owner/name");

  let viewer: string | undefined;

  /** What `gh api` answers, as text. */
  const ghText = (args: string[], input?: string, timeout = 30_000): string => {
    const r = spawnSync("gh", ["api", "--hostname", host, ...args], {
      env: withoutRelativeXdg(env),
      input,
      encoding: "utf8",
      timeout,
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

    return r.stdout;
  };

  const gh = (args: string[], input?: string, timeout?: number): unknown => JSON.parse(ghText(args, input, timeout));

  const milestoneList = () =>
    (gh(["--paginate", "--slurp", `repos/${repo}/milestones?state=all&per_page=100`]) as { title: unknown; number: unknown }[][])
      .flat()
      .map((m) => ({ title: String(m.title), number: Number(m.number) }));

  const checkIssueLabels = (pages: unknown) => (pages as { name: unknown }[][]).flat().map((l) => String(l.name));

  /** A login as GitHub allows it, so nothing else reaches the text of a mention. */
  const login = (name: string) => {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(name)) throw new LthError(`not a GitHub login: ${name}`, "give the person's login");

    return name;
  };

  const number = (id: string) => {
    if (!/^[1-9]\d*$/.test(id)) throw new LthError(`not an issue number: ${id}`, "give the issue's number, as in lth issue 6");

    return id;
  };

  /** An issue's number and GitHub's own id for it, which sub-issues and dependencies take. */
  const issueIds = (id: string) => {
    const raw = gh([`repos/${repo}/issues/${number(id)}`]) as { id: unknown; number: unknown; body?: unknown; state?: unknown };

    return { n: String(raw.number), dbId: Number(raw.id), body: String(raw.body ?? ""), state: raw.state === "closed" ? "closed" : "open" };
  };

  /** Whether an issue GitHub answers lives in this repo: sub-issues and dependencies may live in another. */
  const ours = (i: { repository_url?: unknown }) =>
    String(i.repository_url ?? "")
      .toLowerCase()
      .endsWith(`/repos/${repo.toLowerCase()}`);

  /** The newest pull request from a branch of this repo, as GitHub gives it. */
  const newestPull = (head: string): Record<string, unknown> | undefined => {
    const owner = repo.split("/")[0]!;
    const pages = gh([
      "--paginate",
      "--slurp",
      `repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${head}`)}&per_page=100`,
    ]) as Record<string, unknown>[][];

    return pages.flat().sort((a, b) => Number(b.number) - Number(a.number))[0];
  };

  const notFound = (e: unknown) => e instanceof LthError && e.code === 3;

  /** The issues blocking one, from the dependencies API; undefined where the server has none. */
  const blockedBy = (n: string) => {
    try {
      return (
        gh(["--paginate", "--slurp", `repos/${repo}/issues/${n}/dependencies/blocked_by?per_page=100`]) as Record<string, unknown>[][]
      )
        .flat()
        .filter(ours)
        .map((i) => ({ id: String(i.number), dbId: Number(i.id), state: i.state === "closed" ? ("closed" as const) : ("open" as const) }));
    } catch (e) {
      if (notFound(e)) return undefined;

      throw e;
    }
  };

  /** The issue's parent, or undefined when it has none. */
  const parentOf = (n: string) => {
    try {
      const p = gh([`repos/${repo}/issues/${n}/parent`]) as Record<string, unknown>;

      return ours(p) ? String(p.number) : undefined;
    } catch (e) {
      if (notFound(e)) return undefined;

      throw e;
    }
  };

  return {
    name: "github",
    textMentions: true,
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

    /** A mention is an `@login` before the text: GitHub notifies every login written in a comment. */
    comment(id, body, mentions = []) {
      const n = number(id);
      const text = mentions.length > 0 ? `${mentions.map((m) => `@${login(m)}`).join(" ")}\n\n${body}` : body;
      let posted: { html_url: unknown };

      try {
        posted = gh(["-X", "POST", `repos/${repo}/issues/${n}/comments`, "--input", "-"], JSON.stringify({ body: text })) as {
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

    /** GitHub has no status field: the `status/*` labels are the status, one at a time; an empty status clears them. */
    setStatus(id, status) {
      const n = number(id);

      if (!/^[a-z0-9-]*$/.test(status)) throw new LthError(`not a status: ${status}`, "use a status such as in-progress");

      const label = status === "" ? undefined : `status/${status}`;
      const pages = gh(["--paginate", "--slurp", `repos/${repo}/issues/${n}/labels?per_page=100`]) as { name: unknown }[][];
      const current = pages.flat().map((l) => String(l.name));

      for (const old of current) {
        if (old.startsWith("status/") && old !== label) gh(["-X", "DELETE", `repos/${repo}/issues/${n}/labels/${segment(old)}`]);
      }

      if (label && !current.includes(label))
        gh(["-X", "POST", `repos/${repo}/issues/${n}/labels`, "--input", "-"], JSON.stringify({ labels: [label] }));
    },

    closeIssue(id) {
      const n = number(id);

      if ((gh([`repos/${repo}/issues/${n}`]) as { state?: unknown }).state === "closed") return "already";

      gh(["-X", "PATCH", `repos/${repo}/issues/${n}`, "--input", "-"], JSON.stringify({ state: "closed", state_reason: "completed" }));

      return "closed";
    },

    labels() {
      const pages = gh(["--paginate", "--slurp", `repos/${repo}/labels?per_page=100`]) as { name: unknown }[][];

      return pages.flat().map((l) => String(l.name));
    },

    createLabel(name) {
      gh(["-X", "POST", `repos/${repo}/labels`, "--input", "-"], JSON.stringify({ name }));
    },

    createIssue({ title, body, labels, assignees = [] }) {
      let posted: { number: unknown; html_url: unknown; labels?: unknown[]; assignees?: { login?: unknown }[] };
      const asked = { title, body, labels, ...(assignees.length > 0 ? { assignees: assignees.map(login) } : {}) };

      try {
        posted = gh(["-X", "POST", `repos/${repo}/issues`, "--input", "-"], JSON.stringify(asked)) as typeof posted;
      } catch (e) {
        // A refusal GitHub answered (4xx) created nothing; a lost or failed answer may come after it did.
        if (!(e instanceof LthError) || !/^gh (did not answer|failed)/.test(e.message) || /HTTP 4\d\d/.test(e.message)) throw e;

        throw new LthError(e.message, `look for the issue in ${repo} before running it again: GitHub may have created it`, e.code);
      }

      // Without push access GitHub drops the labels and still creates the issue.
      const got = (posted.labels ?? []).map((l) => (typeof l === "string" ? l : String((l as { name: unknown }).name)));

      const assigned = (posted.assignees ?? []).map((u) => String(u.login));

      return {
        id: String(posted.number),
        url: String(posted.html_url),
        labels: got,
        ...(assignees.length > 0 ? { assignees: assigned } : {}),
      };
    },

    listIssues({ state, labels }) {
      const query = `state=${state}${labels.length > 0 ? `&labels=${encodeURIComponent(labels.join(","))}` : ""}&per_page=100`;
      // Every page of a large repo, pull requests included, in one call: more time than a single request.
      const pages = gh(["--paginate", "--slurp", `repos/${repo}/issues?${query}`], undefined, 180_000) as Record<string, unknown>[][];
      const login = (u: unknown) => String((u as { login?: unknown } | null)?.login ?? "ghost");

      return pages
        .flat()
        .filter((i) => i.pull_request === undefined)
        .map((i): IssueLine => ({
          id: String(i.number),
          title: String(i.title),
          state: i.state === "closed" ? "closed" : "open",
          author: login(i.user),
          labels: (i.labels as unknown[]).map((l) => (typeof l === "string" ? l : String((l as { name: unknown }).name))),
        }));
    },

    editIssue(id, change) {
      const n = number(id);
      const edited = gh(["-X", "PATCH", `repos/${repo}/issues/${n}`, "--input", "-"], JSON.stringify(change)) as { html_url: unknown };

      return { url: String(edited.html_url) };
    },

    changeLabels(id, { add, remove }) {
      const n = number(id);
      // Every name checked before the first request: a bad one later must not leave earlier ones removed.
      const paths = remove.map((old) => `repos/${repo}/issues/${n}/labels/${segment(old)}`);

      for (const path of paths) {
        try {
          gh(["-X", "DELETE", path]);
        } catch (e) {
          // A label the issue does not carry is already removed.
          if (!(e instanceof LthError && e.code === 3)) throw e;
        }
      }

      if (add.length > 0) gh(["-X", "POST", `repos/${repo}/issues/${n}/labels`, "--input", "-"], JSON.stringify({ labels: add }));

      return checkIssueLabels(gh(["--paginate", "--slurp", `repos/${repo}/issues/${n}/labels?per_page=100`]));
    },

    /** The users GitHub lets be assigned in the repo, the ones a mention is offered for too: by login only, GitHub gives no name or email. */
    members() {
      const pages = gh(["--paginate", "--slurp", `repos/${repo}/assignees?per_page=100`]) as { login: unknown }[][];

      return pages.flat().map((u): Person => {
        const name = String(u.login);

        return { id: name, name, label: name };
      });
    },

    /** GitHub answers it only to someone who can write themselves; a login it does not know, or no answer, tells nothing. */
    canWrite(author) {
      let permission: unknown;

      try {
        permission = (gh([`repos/${repo}/collaborators/${segment(author)}/permission`]) as { permission?: unknown }).permission;
      } catch {
        return undefined;
      }

      // `maintain` is answered as write and `triage` as read.
      if (permission === "admin" || permission === "write") return true;

      return permission === "read" || permission === "none" ? false : undefined;
    },

    /** GitHub drops an assignee it does not accept without failing: the answer is who is assigned after. */
    assign(id, { add, remove }) {
      const n = number(id);

      if (remove.length > 0)
        gh(["-X", "DELETE", `repos/${repo}/issues/${n}/assignees`, "--input", "-"], JSON.stringify({ assignees: remove.map(login) }));

      if (add.length > 0)
        gh(["-X", "POST", `repos/${repo}/issues/${n}/assignees`, "--input", "-"], JSON.stringify({ assignees: add.map(login) }));

      return ((gh([`repos/${repo}/issues/${n}`]) as { assignees?: { login: unknown }[] }).assignees ?? []).map((u) => String(u.login));
    },

    milestones() {
      return milestoneList().map((m) => m.title);
    },

    setMilestone(id, milestone) {
      const n = number(id);
      const found = milestone === null ? null : milestoneList().find((m) => m.title === milestone)?.number;

      if (found === undefined) throw new LthError(`the repo has no milestone ${milestone}`, "use a milestone the repo has", 3);

      gh(["-X", "PATCH", `repos/${repo}/issues/${n}`, "--input", "-"], JSON.stringify({ milestone: found }));
    },

    /** The dependencies API and sub-issues; where the server has no dependencies API, the body's `Blocked by #N` lines. */
    relations(id) {
      const issue = issueIds(id);
      const api = blockedBy(issue.n);
      const blockers =
        api?.map(({ id, state }) => ({ id, state })) ??
        linesToRead(issue.body).flatMap((b) => {
          try {
            return [{ id: b, state: issueIds(b).state as "open" | "closed" }];
          } catch (e) {
            // A line naming an issue the repo does not have blocks nothing.
            if (notFound(e)) return [];

            throw e;
          }
        });
      let children: string[] = [];

      try {
        children = (gh(["--paginate", "--slurp", `repos/${repo}/issues/${issue.n}/sub_issues?per_page=100`]) as Record<string, unknown>[][])
          .flat()
          .filter(ours)
          .map((i) => String(i.number));
      } catch (e) {
        if (!notFound(e)) throw e;
      }

      return { blockers, parent: parentOf(issue.n) ?? null, children };
    },

    block(id, blocker, remove) {
      const issue = issueIds(id);

      if (number(blocker) === issue.n) throw new LthError(`issue ${issue.n} cannot block itself`, "name another issue", 3);

      const now = blockedBy(issue.n);

      // A line naming an issue the repo does not have can still be taken away, never written.
      if (now === undefined) {
        if (!remove) issueIds(blocker);

        return "body";
      }

      const by = issueIds(blocker);

      const has = now.some((b) => b.id === by.n);

      if (has === !remove) return "recorded";

      if (remove) gh(["-X", "DELETE", `repos/${repo}/issues/${issue.n}/dependencies/blocked_by/${by.dbId}`]);
      else
        gh(
          ["-X", "POST", `repos/${repo}/issues/${issue.n}/dependencies/blocked_by`, "--input", "-"],
          JSON.stringify({ issue_id: by.dbId }),
        );

      return "recorded";
    },

    /** A sub-issue of the parent, which GitHub moves from the parent it had. */
    setParent(id, parent) {
      const child = issueIds(id);

      if (parent === null) {
        const now = parentOf(child.n);

        if (now !== undefined)
          gh(["-X", "DELETE", `repos/${repo}/issues/${now}/sub_issue`, "--input", "-"], JSON.stringify({ sub_issue_id: child.dbId }));

        return;
      }

      const p = issueIds(parent);

      if (p.n === child.n) throw new LthError(`issue ${child.n} cannot be its own parent`, "name another issue", 3);

      if (parentOf(child.n) === p.n) return;

      gh(
        ["-X", "POST", `repos/${repo}/issues/${p.n}/sub_issues`, "--input", "-"],
        JSON.stringify({ sub_issue_id: child.dbId, replace_parent: true }),
      );
    },

    pullRequest(head) {
      const newest = newestPull(head);

      if (!newest) return undefined;

      const ref = (r: unknown) => r as { ref?: unknown; sha?: unknown };
      const pr: PullRequest = {
        number: String(newest.number),
        url: String(newest.html_url),
        state: newest.merged_at ? "merged" : newest.state === "closed" ? "closed" : "open",
        head: String(ref(newest.head).ref),
        base: String(ref(newest.base).ref),
        headSha: String(ref(newest.head).sha),
        ...(typeof newest.draft === "boolean" ? { draft: newest.draft } : {}),
      };

      return pr;
    },

    /** GitHub gives `null` for an empty description. */
    pullRequestText(head) {
      const newest = newestPull(head);

      return newest ? { title: String(newest.title), body: String(newest.body ?? "") } : undefined;
    },

    noAttachments: () => noGithubAttachments(host, env),

    /** GitHub Flavored Markdown in the repo's context, as it renders a description; the API answers HTML, not JSON. */
    renderMarkdown: (text) => ghText(["-X", "POST", "markdown", "--input", "-"], JSON.stringify({ text, mode: "gfm", context: repo })),

    editPullRequest(number, { title, body, attachments }) {
      if (attachments) {
        const args = ["edit", String(Number(number)), "-R", `${host}/${repo}`, `--title=${title}`];
        const { problem } = ghPrAttach(env, args, body, attachments);

        return problem === undefined ? {} : { uploadProblem: problem };
      }

      gh(["-X", "PATCH", `repos/${repo}/pulls/${Number(number)}`, "--input", "-"], JSON.stringify({ title, body }));

      return {};
    },

    createPullRequest({ title, body, head, base, draft, assignee, attachments }) {
      let posted: { number: unknown; html_url: unknown };
      let uploadProblem: string | undefined;

      try {
        if (attachments) {
          const flags = [`--head=${head}`, `--base=${base}`, `--title=${title}`, ...(draft ? ["--draft"] : [])];
          const { url, problem } = ghPrAttach(env, ["create", "-R", `${host}/${repo}`, ...flags], body, attachments);

          posted = { number: url.split("/").at(-1), html_url: url };
          uploadProblem = problem;
        } else {
          posted = gh(["-X", "POST", `repos/${repo}/pulls`, "--input", "-"], JSON.stringify({ title, body, head, base, draft })) as {
            number: unknown;
            html_url: unknown;
          };
        }
      } catch (e) {
        if (!(e instanceof LthError) || !/^gh (did not answer|failed)/.test(e.message)) throw e;

        throw new LthError(e.message, `look for a pull request from ${head} before running it again: GitHub may have opened it`, e.code);
      }

      const number = String(posted.number);
      let assigned = true;

      try {
        gh(["-X", "POST", `repos/${repo}/issues/${number}/assignees`, "--input", "-"], JSON.stringify({ assignees: [assignee] }));
      } catch {
        assigned = false;
      }

      return { number, url: String(posted.html_url), assigned, ...(uploadProblem === undefined ? {} : { uploadProblem }) };
    },

    /** Check runs (Actions and apps) and commit statuses (older integrations), as one list. */
    checks(sha) {
      if (!/^[0-9a-f]{7,64}$/.test(sha)) throw new LthError(`not a commit: ${sha}`, "this is a bug in lth");

      const runs = (gh(["--paginate", "--slurp", `repos/${repo}/commits/${sha}/check-runs?per_page=100`]) as { check_runs?: unknown[] }[])
        .flatMap((p) => p.check_runs ?? [])
        .map((r) => r as Record<string, unknown>);
      const statuses = (gh(["--paginate", "--slurp", `repos/${repo}/commits/${sha}/status?per_page=100`]) as { statuses?: unknown[] }[])
        .flatMap((p) => p.statuses ?? [])
        .map((s) => s as Record<string, unknown>);

      const fromRun = (r: Record<string, unknown>): CheckRun["state"] => {
        if (r.status !== "completed") return "pending";

        return r.conclusion === "success" ? "success" : r.conclusion === "skipped" || r.conclusion === "neutral" ? "skipped" : "failure";
      };

      const fromStatus = (s: Record<string, unknown>): CheckRun["state"] =>
        s.state === "success" ? "success" : s.state === "pending" ? "pending" : "failure";

      /** An ISO time from the API's, when it holds one. */
      const when = (value: unknown, settled: boolean) => {
        const t = settled && typeof value === "string" ? Date.parse(value) : NaN;

        return Number.isNaN(t) ? {} : { completedAt: new Date(t).toISOString() };
      };

      return [
        ...runs.map((r) => ({
          name: String(r.name),
          state: fromRun(r),
          ...(r.html_url ? { url: String(r.html_url) } : {}),
          ...when(r.completed_at, r.status === "completed"),
        })),
        ...statuses.map((s) => ({
          name: String(s.context),
          state: fromStatus(s),
          ...(s.target_url ? { url: String(s.target_url) } : {}),
          ...when(s.updated_at, fromStatus(s) !== "pending"),
        })),
      ];
    },

    /** From branch protection; a branch without it, or a login that may not read it, says nothing. */
    requiredChecks(base) {
      const branch = segment(base);

      try {
        const r = gh([`repos/${repo}/branches/${branch}/protection/required_status_checks`]) as {
          contexts?: unknown[];
          checks?: { context?: unknown }[];
        };

        return [...new Set([...(r.contexts ?? []).map(String), ...(r.checks ?? []).map((c) => String(c.context))])];
      } catch {
        return undefined;
      }
    },

    /** The compare of the base with the head; a base or a head GitHub does not know says nothing. */
    compare(base, head) {
      if (!/^[0-9a-f]{7,64}$/.test(head)) throw new LthError(`not a commit: ${head}`, "this is a bug in lth");

      try {
        const r = gh([`repos/${repo}/compare/${segment(base)}...${head}`]) as { base_commit?: { sha?: unknown }; behind_by?: unknown };
        const baseSha = r.base_commit?.sha;

        return typeof baseSha === "string" && Number.isInteger(r.behind_by) ? { baseSha, behindBy: r.behind_by as number } : undefined;
      } catch {
        return undefined;
      }
    },

    /** GitHub lists at most 300 files in a compare: with that many, it cannot say they are all. */
    changedFiles(base, head) {
      if (!/^[0-9a-f]{7,64}$/.test(head)) throw new LthError(`not a commit: ${head}`, "this is a bug in lth");

      try {
        const r = gh([`repos/${repo}/compare/${segment(base)}...${head}`]) as { files?: unknown };

        if (!Array.isArray(r.files) || r.files.length >= 300) return undefined;

        return r.files.flatMap((f) => {
          const file = f as { filename?: unknown; previous_filename?: unknown };

          return [file.filename, file.previous_filename].filter((n): n is string => typeof n === "string");
        });
      } catch {
        return undefined;
      }
    },

    /** Actions runs on the commit that failed, each started again on its failed jobs only. */
    retarget(number, base) {
      gh(["-X", "PATCH", `repos/${repo}/pulls/${Number(number)}`, "--input", "-"], JSON.stringify({ base }));
    },

    recentReviews() {
      const [owner, name] = parts;

      try {
        const answer = gh(["graphql", "--input", "-"], JSON.stringify({ query: RECENT_REVIEWS, variables: { owner, name } })) as {
          data: {
            repository: {
              pullRequests: {
                nodes: {
                  number: number;
                  author: { login: string } | null;
                  files: { nodes: { path: string }[] } | null;
                  reviews: { nodes: { author: { __typename: string; login: string } | null }[] } | null;
                }[];
              };
            };
          };
        };

        return answer.data.repository.pullRequests.nodes.map((pr): ReviewedPull => {
          // An author's replies on their own pull request count as reviews; an app or a deleted user reviews nothing.
          const people = (pr.reviews?.nodes ?? []).flatMap((r) =>
            r.author?.__typename === "User" && r.author.login !== pr.author?.login ? [r.author.login] : [],
          );

          return { number: String(pr.number), files: (pr.files?.nodes ?? []).map((f) => f.path), reviewers: [...new Set(people)] };
        });
      } catch {
        return undefined;
      }
    },

    /** One request each: GitHub refuses them all when it refuses one (422). */
    requestReviewers(id, reviewers) {
      const path = `repos/${repo}/pulls/${number(id)}/requested_reviewers`;

      const bodies = reviewers.map((who) => {
        const [owner, team, ...rest] = who.split("/");

        // An enterprise's managed users have an underscore in their login, which no mention needs here.
        if (team === undefined) return { who, body: { reviewers: [login(who.replaceAll("_", "-")) && who] } };

        if (owner!.toLowerCase() !== parts[0]!.toLowerCase() || rest.length > 0 || !/^[A-Za-z0-9_-]+$/.test(team))
          throw new LthError(`not a team of ${parts[0]}: ${who}`, "give a login, or a team of the repo's organization as org/team");

        return { who, body: { team_reviewers: [team] } };
      });

      const asked: string[] = [];
      let refused: LthError | undefined;

      for (const { who, body } of bodies) {
        try {
          gh(["-X", "POST", path, "--input", "-"], JSON.stringify(body));
          asked.push(who);
        } catch (e) {
          if (e instanceof LthError && /HTTP 422/.test(e.message)) {
            refused ??= e;
            continue;
          }

          // Those asked before it were notified already: they are said, and the rest are left to ask again.
          if (asked.length > 0) break;

          throw e;
        }
      }

      // With nobody asked, GitHub's reason is what the user needs.
      if (asked.length === 0 && refused) throw refused;

      return asked;
    },

    markReady(id) {
      const pr = gh([`repos/${repo}/pulls/${number(id)}`]) as { node_id: unknown };
      const answer = gh(["graphql", "--input", "-"], JSON.stringify({ query: MARK_READY, variables: { id: String(pr.node_id) } })) as {
        data?: { markPullRequestReadyForReview?: { pullRequest?: { isDraft?: unknown } } };
      };

      if (answer.data?.markPullRequestReadyForReview?.pullRequest?.isDraft !== false)
        throw new LthError(`GitHub did not make the pull request #${id} ready`, "look at it on GitHub, then run it again");
    },

    rerunFailed(sha) {
      if (!/^[0-9a-f]{7,64}$/.test(sha)) throw new LthError(`not a commit: ${sha}`, "this is a bug in lth");

      const failed = (
        gh(["--paginate", "--slurp", `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`]) as { workflow_runs?: unknown[] }[]
      )
        .flatMap((p) => p.workflow_runs ?? [])
        .map((r) => r as Record<string, unknown>)
        .filter((r) => r.status === "completed" && ["failure", "timed_out", "cancelled", "startup_failure"].includes(String(r.conclusion)));

      // One refused (too old, or a run that never started) must not hide the ones already started.
      const refused: string[] = [];

      for (const run of failed) {
        try {
          gh(["-X", "POST", `repos/${repo}/actions/runs/${Number(run.id)}/rerun-failed-jobs`]);
        } catch (e) {
          refused.push(e instanceof Error ? e.message : String(e));
        }
      }

      if (failed.length > 0 && refused.length === failed.length)
        throw new LthError(`GitHub could not start the failed runs again: ${refused[0]}`, "tell the user");

      return failed.length - refused.length;
    },
  };
}
