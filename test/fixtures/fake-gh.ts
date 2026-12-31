/**
 * A stand-in for `gh`, as strict as the real one for the calls lathe makes: an unknown call fails as
 * gh does, comments come in pages of 100, a missing login and a missing issue fail with gh's exit
 * codes and messages. Its state is a JSON file named by FAKE_GH_STATE; posted comments are added to it.
 */
import { spawnSync } from "node:child_process";
import { prAttach } from "./fake-gh-attach.ts";
import { renderAsRead } from "../harness-render.ts";
import { appendFileSync, readFileSync, writeFileSync, writeSync } from "node:fs";

export interface State {
  loggedIn: boolean;
  login: string;
  host: string;
  /** By `owner/name`; a repo missing here answers 404. */
  visibility?: Record<string, string>;
  /** Pull requests by `owner/name`, as GitHub lists them. */
  pulls?: Record<
    string,
    {
      number: number;
      title: string;
      body: string;
      head: string;
      base: string;
      sha: string;
      state: string;
      merged: boolean;
      draft: boolean;
      assignees: string[];
      reviewers?: string[];
      author?: string;
      files?: string[];
      reviews?: { login: string; type: string }[];
    }[]
  >;
  /** Check runs and commit statuses by commit. */
  checkRuns?: Record<string, { name: string; status: string; conclusion: string | null }[]>;
  statuses?: Record<string, { context: string; state: string }[]>;
  /** GitHub answers a label removal with 404 and keeps it (a token that may not triage). */
  ignoreLabelRemoval?: boolean;
  /** GitHub fails to set a milestone (a server error). */
  failMilestone?: boolean;
  /** GitHub drops the assignees of a new issue (a user without push access). */
  dropAssignees?: boolean;
  /** GitHub drops the labels of a new issue (a user without push access). */
  dropLabels?: boolean;
  /** GitHub refuses to create an issue (HTTP 410, issues turned off). */
  refuseCreate?: boolean;
  /** Milestones by `owner/name`. */
  milestones?: Record<string, { title: string; number: number }[]>;
  /** The labels a repo has, by `owner/name`; missing, every label its issues carry. */
  repoLabels?: Record<string, string[]>;
  /** The users that can be assigned, by `owner/name`; missing, the login and `someone-else`. */
  assignable?: Record<string, string[]>;
  /** What each login may do in a repo; missing, GitHub refuses to say (HTTP 403, as to a user who cannot write). */
  permissions?: Record<string, string>;
  /** Required checks by `owner/name@branch`; a branch missing here has no protection (404). */
  protection?: Record<string, string[]>;
  /** Compares by `owner/name@base...head`: the base's last commit and how far behind the head is; missing, 404. */
  compares?: Record<string, { sha: string; behindBy: number; files?: { filename: string; previous_filename?: string }[] }>;
  /** Actions runs by commit; a rerun of the failed jobs is recorded in `reruns`. */
  actionRuns?: Record<string, { id: number; status: string; conclusion: string | null }[]>;
  reruns?: number[];
  /** A reviewer whose request GitHub fails on (HTTP 502). */
  failReviewer?: string;
  /** Runs GitHub refuses to start again (HTTP 403). */
  refuseRerun?: number[];
  /** GitHub fails to render a Markdown text (HTTP 403, a rate limit). */
  failRender?: boolean;
  /** A `gh` from before `--attach`. */
  oldGh?: boolean;
  /** An attached file whose upload GitHub refuses; those after it are not tried. */
  failUpload?: string;
  /** The files uploaded, in order, as text. */
  uploaded?: string[];
  issues: Record<
    string,
    {
      number: number;
      title: string;
      state: string;
      user: string;
      body: string;
      labels: string[];
      comments: { id: number; user: string; body: string; created_at: string }[];
      milestone?: number | null;
      pull?: boolean;
      assignees?: string[];
      /** The issues blocking it, by `owner/name#N`. */
      blockedBy?: string[];
      /** Its parent, by `owner/name#N`. */
      parent?: string;
    }
  >;
  /** The server has no issue dependencies API: every call to it answers 404. */
  noDependencies?: boolean;
}

const file = process.env.FAKE_GH_STATE!;
const state = JSON.parse(readFileSync(file, "utf8")) as State;
const argv = process.argv.slice(2);

// Every call, one per line, when a test asks which requests were made.
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(argv) + "\n");

function die(code: number, message: string): never {
  process.stderr.write(message + "\n");
  process.exit(code);
}

function out(value: unknown): never {
  // Written synchronously: a large answer on a pipe would be cut by exit otherwise.
  writeSync(1, JSON.stringify(value) + "\n");
  process.exit(0);
}

if (argv.join(" ") === "pr create --help") {
  writeSync(1, `FLAGS\n${state.oldGh ? "" : "      --attach file\n"}  -b, --body string\n`);
  process.exit(0);
}

if (!state.loggedIn) die(4, "To get started with GitHub CLI, please run:  gh auth login");

if (argv[0] === "pr" && (argv[1] === "create" || argv[1] === "edit")) prAttach(state, argv.slice(1), file, die);

if (argv[0] !== "api" || argv[1] !== "--hostname") die(1, `unknown command ${JSON.stringify(argv)} for fake gh`);

if (argv[2] !== state.host) die(1, `none of the git remotes configured for this repository point to a known GitHub host: ${argv[2]}`);

const rest = argv.slice(3);

const issueOf = (path: string) => {
  const m = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(path);
  const issue = m ? state.issues[`${m[1]}#${m[2]}`] : undefined;

  if (!issue) die(1, "gh: Not Found (HTTP 404)");

  return { key: `${m![1]}#${m![2]}`, issue, repo: m![1]! };
};

/** GitHub's own id of an issue, which sub-issues and dependencies take. */
function dbIdOf(key: string) {
  return 5000 + Object.keys(state.issues).indexOf(key);
}

const keyOfDbId = (id: number) => Object.keys(state.issues)[id - 5000];

/** An issue as the sub-issues and dependencies APIs list it, with the repo it lives in. */
const linked = (key: string) => {
  const issue = state.issues[key]!;

  return {
    number: issue.number,
    id: dbIdOf(key),
    state: issue.state,
    repository_url: `https://api.${state.host}/repos/${key.split("#")[0]}`,
  };
};

if (rest.length === 1 && rest[0] === "user") out({ login: state.login });

if (rest.join(" ") === "-X POST markdown --input -") {
  const { text, mode, context } = JSON.parse(readFileSync(0, "utf8")) as Record<string, unknown>;

  if (state.failRender) die(1, "gh: API rate limit exceeded (HTTP 403)");

  if (typeof text !== "string" || mode !== "gfm" || !/^[^/]+\/[^/]+$/.test(String(context))) die(1, "gh: Invalid request (HTTP 422)");

  // HTML, not JSON, as GitHub answers it.
  writeSync(1, renderAsRead(text));
  process.exit(0);
}

{
  const save = () => writeFileSync(file, JSON.stringify(state));
  const path = rest.find((r) => r.startsWith("repos/")) ?? "";
  const dependencies = /^repos\/[^/]+\/[^/]+\/issues\/\d+\/dependencies\/blocked_by(?:\/(\d+)|\?per_page=100)?$/.exec(path);

  if (dependencies) {
    if (state.noDependencies) die(1, "gh: Not Found (HTTP 404)");

    const { issue, key } = issueOf(path);

    if (rest[0] === "--paginate") out([(issue.blockedBy ?? []).map(linked)]);

    if (rest[1] === "POST") {
      const asked = keyOfDbId((JSON.parse(readFileSync(0, "utf8")) as { issue_id: number }).issue_id);

      if (!asked) die(1, "gh: Validation Failed (HTTP 422)");

      issue.blockedBy = [...new Set([...(issue.blockedBy ?? []), asked])];
      state.issues[key] = issue;
      save();
      out(linked(asked));
    }

    if (rest[1] === "DELETE") {
      const gone = keyOfDbId(Number(dependencies[1]));

      if (!gone || !(issue.blockedBy ?? []).includes(gone)) die(1, "gh: Not Found (HTTP 404)");

      issue.blockedBy = issue.blockedBy!.filter((b) => b !== gone);
      state.issues[key] = issue;
      save();
      out(linked(key));
    }
  }

  if (rest.length === 1 && /^repos\/[^/]+\/[^/]+\/issues\/\d+\/parent$/.test(path)) {
    const { issue } = issueOf(path);

    if (!issue.parent) die(1, "gh: Not Found (HTTP 404)");

    out(linked(issue.parent));
  }

  if (rest[0] === "--paginate" && /^repos\/[^/]+\/[^/]+\/issues\/\d+\/sub_issues\?per_page=100$/.test(path)) {
    const { key } = issueOf(path);

    out([
      Object.keys(state.issues)
        .filter((k) => state.issues[k]!.parent === key)
        .map(linked),
    ]);
  }

  if (rest[0] === "-X" && /^repos\/[^/]+\/[^/]+\/issues\/\d+\/sub_issues?$/.test(path)) {
    const { key } = issueOf(path);
    const asked = JSON.parse(readFileSync(0, "utf8")) as { sub_issue_id: number; replace_parent?: boolean };
    const child = keyOfDbId(asked.sub_issue_id);

    if (!child) die(1, "gh: Validation Failed (HTTP 422)");

    if (rest[1] === "POST" && path.endsWith("/sub_issues")) {
      if (state.issues[child]!.parent && !asked.replace_parent) die(1, "gh: Validation Failed (HTTP 422)");

      state.issues[child]!.parent = key;
      save();
      out(linked(key));
    }

    if (rest[1] === "DELETE" && path.endsWith("/sub_issue")) {
      if (state.issues[child]!.parent !== key) die(1, "gh: Not Found (HTTP 404)");

      delete state.issues[child]!.parent;
      save();
      out(linked(key));
    }
  }
}

if (rest.length === 1 && /^repos\/[^/]+\/[^/]+$/.test(rest[0]!)) {
  const visibility = state.visibility?.[rest[0]!.slice(6)];

  if (!visibility) die(1, "gh: Not Found (HTTP 404)");

  out({ full_name: rest[0]!.slice(6), private: visibility !== "public", visibility });
}

if (rest.length === 1 && /^repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(rest[0]!)) {
  const { issue, repo } = issueOf(rest[0]!);

  out({
    number: issue.number,
    title: issue.title,
    html_url: `https://${state.host}/${repo}/issues/${issue.number}`,
    state: issue.state,
    user: { login: issue.user },
    body: issue.body,
    labels: issue.labels.map((name) => ({ name })),
    assignees: (issue.assignees ?? []).map((login) => ({ login })),
    id: dbIdOf(`${repo}#${issue.number}`),
  });
}

if (
  rest.length === 3 &&
  rest[0] === "--paginate" &&
  rest[1] === "--slurp" &&
  /^repos\/[^/]+\/[^/]+\/issues\/\d+\/comments\?per_page=100$/.test(rest[2]!)
) {
  const { issue } = issueOf(rest[2]!);
  const pages = [];

  for (let i = 0; i < Math.max(1, issue.comments.length); i += 100) {
    pages.push(
      issue.comments.slice(i, i + 100).map((c) => ({ id: c.id, user: { login: c.user }, body: c.body, created_at: c.created_at })),
    );
  }

  out(pages);
}

if (
  rest.length === 3 &&
  rest[0] === "--paginate" &&
  rest[1] === "--slurp" &&
  /^repos\/[^/]+\/[^/]+\/issues\/\d+\/labels\?per_page=100$/.test(rest[2]!)
) {
  const { issue } = issueOf(rest[2]!);
  const pages = [];

  for (let i = 0; i < Math.max(1, issue.labels.length); i += 100) pages.push(issue.labels.slice(i, i + 100).map((name) => ({ name })));

  out(pages);
}

if (rest.length === 3 && rest[0] === "-X" && rest[1] === "DELETE" && /\/issues\/\d+\/labels\/[^/]+$/.test(rest[2]!)) {
  const { issue, key } = issueOf(rest[2]!);
  const name = decodeURIComponent(rest[2]!.split("/").at(-1)!);

  if (!issue.labels.includes(name) || state.ignoreLabelRemoval) die(1, "gh: Label does not exist (HTTP 404)");

  issue.labels = issue.labels.filter((l) => l !== name);
  state.issues[key] = issue;
  writeFileSync(file, JSON.stringify(state));
  out([]);
}

if (rest.length === 5 && rest[0] === "-X" && rest[1] === "POST" && /\/issues\/\d+\/labels$/.test(rest[2]!) && rest[3] === "--input") {
  const { issue, key } = issueOf(rest[2]!);
  const labels = (JSON.parse(readFileSync(0, "utf8")) as { labels: string[] }).labels;

  issue.labels = [...new Set([...issue.labels, ...labels])];
  state.issues[key] = issue;
  writeFileSync(file, JSON.stringify(state));
  out(issue.labels.map((name) => ({ name })));
}

if (
  rest.length === 5 &&
  rest[0] === "-X" &&
  rest[1] === "POST" &&
  /\/comments$/.test(rest[2]!) &&
  rest[3] === "--input" &&
  rest[4] === "-"
) {
  const { issue, repo, key } = issueOf(rest[2]!);
  const body = (JSON.parse(readFileSync(0, "utf8")) as { body?: unknown }).body;

  if (typeof body !== "string" || body === "") die(1, "gh: Validation Failed (HTTP 422)");

  const id = 9000 + issue.comments.length;

  issue.comments.push({ id, user: state.login, body, created_at: "2026-12-14T00:00:00Z" });
  state.issues[key] = issue;
  writeFileSync(file, JSON.stringify(state));
  out({ id, html_url: `https://${state.host}/${repo}/issues/${issue.number}#issuecomment-${id}`, body });
}

const save = () => writeFileSync(file, JSON.stringify(state));

const pullsMatch =
  rest.length === 3 && rest[0] === "--paginate" && rest[1] === "--slurp"
    ? /^repos\/([^/]+\/[^/]+)\/pulls\?state=all&head=([^&]+)&per_page=100$/.exec(rest[2]!)
    : null;

if (pullsMatch) {
  const head = decodeURIComponent(pullsMatch[2]!).split(":")[1];
  const list = (state.pulls?.[pullsMatch[1]!] ?? []).filter((p) => p.head === head);

  out([
    list.map((p) => ({
      number: p.number,
      title: p.title,
      // GitHub gives null for an empty description.
      body: p.body || null,
      html_url: `https://${state.host}/${pullsMatch[1]}/pull/${p.number}`,
      state: p.state,
      merged_at: p.merged ? "2026-12-14T00:00:00Z" : null,
      draft: p.draft,
      head: { ref: p.head, sha: p.sha },
      base: { ref: p.base },
    })),
  ]);
}

if (rest.length === 5 && rest[0] === "-X" && rest[1] === "POST" && /^repos\/[^/]+\/[^/]+\/pulls$/.test(rest[2]!) && rest[3] === "--input") {
  const repo = rest[2]!.slice(6, -6);
  const pr = JSON.parse(readFileSync(0, "utf8")) as { title: string; body: string; head: string; base: string; draft: boolean };
  const list = ((state.pulls ??= {})[repo] ??= []);

  if (!pr.title || !pr.head || !pr.base) die(1, "gh: Validation Failed (HTTP 422)");

  if (list.some((p) => p.head === pr.head && p.state === "open")) die(1, "gh: A pull request already exists (HTTP 422)");

  const number = 100 + list.length;

  list.push({ number, ...pr, sha: "f".repeat(40), state: "open", merged: false, assignees: [] });
  save();
  out({ number, html_url: `https://${state.host}/${repo}/pull/${number}` });
}

if (
  rest.length === 5 &&
  rest[0] === "-X" &&
  rest[1] === "PATCH" &&
  /^repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(rest[2]!) &&
  rest[3] === "--input"
) {
  const [, owner, name, , number] = rest[2]!.split("/");
  const pr = state.pulls?.[`${owner}/${name}`]?.find((p) => p.number === Number(number));
  const change = JSON.parse(readFileSync(0, "utf8")) as { base?: string; title?: string; body?: string };

  if (!pr || pr.state !== "open") die(1, "gh: Not Found (HTTP 404)");

  Object.assign(pr, change);
  save();
  out({ number: pr.number, base: { ref: pr.base } });
}

const onePull = rest.length === 1 ? /^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(rest[0]!) : null;

if (onePull) {
  const pr = state.pulls?.[onePull[1]!]?.find((p) => p.number === Number(onePull[2]));

  if (!pr) die(1, "gh: Not Found (HTTP 404)");

  out({ number: pr.number, node_id: `PR_${pr.number}`, draft: pr.draft });
}

if (rest.length === 3 && rest[0] === "graphql" && rest[1] === "--input" && rest[2] === "-") {
  const { query, variables } = JSON.parse(readFileSync(0, "utf8")) as { query: string; variables: Record<string, string> };

  if (/markPullRequestReadyForReview/.test(query)) {
    const pr = Object.values(state.pulls ?? {})
      .flat()
      .find((p) => `PR_${p.number}` === variables.id);

    if (!pr) die(1, "gh: Could not resolve to a node with the global id");

    pr.draft = false;
    save();
    out({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
  }

  const pulls = state.pulls?.[`${variables.owner}/${variables.name}`];

  if (!pulls) die(1, "gh: Could not resolve to a Repository");

  out({
    data: {
      repository: {
        pullRequests: {
          nodes: pulls
            .filter((p) => p.merged)
            .map((p) => ({
              number: p.number,
              author: p.author ? { login: p.author } : null,
              files: { nodes: (p.files ?? []).map((path) => ({ path })) },
              reviews: { nodes: (p.reviews ?? []).map((r) => ({ author: { __typename: r.type, login: r.login } })) },
            })),
        },
      },
    },
  });
}

const reviewersPath =
  rest.length === 5 && rest[1] === "POST" ? /^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/requested_reviewers$/.exec(rest[2]!) : null;

if (reviewersPath) {
  const pr = state.pulls?.[reviewersPath[1]!]?.find((p) => p.number === Number(reviewersPath[2]));
  const asked = JSON.parse(readFileSync(0, "utf8")) as { reviewers?: string[]; team_reviewers?: string[] };

  if (!pr) die(1, "gh: Not Found (HTTP 404)");

  if (state.failReviewer && asked.reviewers?.includes(state.failReviewer)) die(1, "gh: Server Error (HTTP 502)");

  // GitHub refuses the whole request when one of them cannot review.
  if ((asked.reviewers ?? []).some((r) => !assignable(reviewersPath[1]!).includes(r)))
    die(1, "gh: Reviews may only be requested from collaborators. (HTTP 422)");

  pr.reviewers = [...(pr.reviewers ?? []), ...(asked.reviewers ?? []), ...(asked.team_reviewers ?? []).map((team) => `team:${team}`)];
  save();
  out({ number: pr.number });
}

function assignable(repo: string): string[] {
  return state.assignable?.[repo] ?? [state.login, "someone-else"];
}

if (
  rest.length === 5 &&
  rest[0] === "-X" &&
  (rest[1] === "POST" || rest[1] === "DELETE") &&
  /^repos\/[^/]+\/[^/]+\/issues\/\d+\/assignees$/.test(rest[2]!)
) {
  const [, owner, name, , number] = rest[2]!.split("/");
  const asked = (JSON.parse(readFileSync(0, "utf8")) as { assignees: string[] }).assignees;
  const pr = rest[1] === "POST" ? state.pulls?.[`${owner}/${name}`]?.find((p) => p.number === Number(number)) : undefined;

  if (pr) {
    pr.assignees.push(...asked);
    save();
    out({ number: pr.number });
  }

  const { issue, key } = issueOf(rest[2]!);
  const now = issue.assignees ?? [];

  // GitHub drops a user it cannot assign, without failing.
  issue.assignees =
    rest[1] === "POST"
      ? [...new Set([...now, ...asked.filter((a) => assignable(`${owner}/${name}`).includes(a))])]
      : now.filter((a) => !asked.includes(a));
  state.issues[key] = issue;
  save();
  out({ number: issue.number, assignees: issue.assignees.map((login) => ({ login })) });
}

const permissionMatch = rest.length === 1 ? /^repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/.exec(rest[0]!) : null;

if (permissionMatch) {
  const permission = state.permissions?.[decodeURIComponent(permissionMatch[1]!)];

  if (permission === undefined) die(1, "gh: Must have push access to view collaborator permission. (HTTP 403)");

  out({ permission });
}

const assigneesMatch =
  rest.length === 3 && rest[0] === "--paginate" && rest[1] === "--slurp"
    ? /^repos\/([^/]+\/[^/]+)\/assignees\?per_page=100$/.exec(rest[2]!)
    : null;

if (assigneesMatch) out([assignable(assigneesMatch[1]!).map((login) => ({ login }))]);

const runsMatch =
  rest.length === 3 && rest[0] === "--paginate"
    ? /^repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]+)\/check-runs\?per_page=100$/.exec(rest[2]!)
    : null;

if (runsMatch) out([{ check_runs: state.checkRuns?.[runsMatch[1]!] ?? [] }]);

const statusMatch =
  rest.length === 3 && rest[0] === "--paginate" ? /^repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]+)\/status\?per_page=100$/.exec(rest[2]!) : null;

if (statusMatch) {
  const all = state.statuses?.[statusMatch[1]!] ?? [];
  const pages = [];

  for (let i = 0; i < Math.max(1, all.length); i += 100) pages.push({ statuses: all.slice(i, i + 100) });

  out(pages);
}

const compareMatch = rest.length === 1 ? /^repos\/([^/]+\/[^/]+)\/compare\/([^/]+)\.\.\.([0-9a-f]+)$/.exec(rest[0]!) : null;

if (compareMatch) {
  const found =
    state.compares?.[`${compareMatch[1]}@${decodeURIComponent(compareMatch[2]!)}...${compareMatch[3]}`] ??
    pushed(decodeURIComponent(compareMatch[2]!), compareMatch[3]!);

  if (!found) die(1, "gh: Not Found (HTTP 404)");

  out({ base_commit: { sha: found.sha }, behind_by: found.behindBy, ahead_by: 1, ...(found.files ? { files: found.files } : {}) });
}

const actionRunsMatch =
  rest.length === 3 && rest[0] === "--paginate" && rest[1] === "--slurp"
    ? /^repos\/[^/]+\/[^/]+\/actions\/runs\?head_sha=([0-9a-f]+)&per_page=100$/.exec(rest[2]!)
    : null;

if (actionRunsMatch) out([{ workflow_runs: state.actionRuns?.[actionRunsMatch[1]!] ?? [] }]);

const rerunMatch =
  rest.length === 3 && rest[0] === "-X" && rest[1] === "POST"
    ? /^repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(rest[2]!)
    : null;

if (rerunMatch) {
  if (state.refuseRerun?.includes(Number(rerunMatch[1]))) die(1, "gh: This workflow run cannot be retried (HTTP 403)");

  state.reruns = [...(state.reruns ?? []), Number(rerunMatch[1])];
  save();
  out({});
}

const protMatch =
  rest.length === 1 ? /^repos\/([^/]+\/[^/]+)\/branches\/([^/]+)\/protection\/required_status_checks$/.exec(rest[0]!) : null;

if (protMatch) {
  const contexts = state.protection?.[`${protMatch[1]}@${decodeURIComponent(protMatch[2]!)}`];

  if (!contexts) die(1, "gh: Branch not protected (HTTP 404)");

  out({ contexts, checks: contexts.map((context) => ({ context })) });
}

if (
  rest.length === 5 &&
  rest[0] === "-X" &&
  rest[1] === "PATCH" &&
  /^repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(rest[2]!) &&
  rest[3] === "--input"
) {
  const { issue, key, repo } = issueOf(rest[2]!);
  const patch = JSON.parse(readFileSync(0, "utf8")) as { state?: string; title?: string; body?: string; milestone?: number | null };

  if (patch.title === "") die(1, "gh: Validation Failed (HTTP 422)");

  if (patch.milestone !== undefined && state.failMilestone) die(1, "gh: Server Error (HTTP 502)");

  if (typeof patch.milestone === "number" && !(state.milestones?.[repo] ?? []).some((m) => m.number === patch.milestone))
    die(1, "gh: Validation Failed (HTTP 422)");

  issue.state = patch.state ?? issue.state;
  issue.title = patch.title ?? issue.title;
  issue.body = patch.body ?? issue.body;

  if (patch.milestone !== undefined) issue.milestone = patch.milestone;

  state.issues[key] = issue;
  save();
  out({ number: issue.number, state: issue.state, html_url: `https://${state.host}/${repo}/issues/${issue.number}` });
}

const listMatch =
  rest.length === 3 && rest[0] === "--paginate" && rest[1] === "--slurp"
    ? /^repos\/([^/]+\/[^/]+)\/issues\?state=(open|closed|all)(?:&labels=([^&]+))?&per_page=100$/.exec(rest[2]!)
    : null;

if (listMatch) {
  const [, repo, wanted, labels] = listMatch;
  const need = labels ? decodeURIComponent(labels).split(",") : [];
  const all = Object.entries(state.issues)
    .filter(([key, i]) => key.startsWith(`${repo}#`) && (wanted === "all" || i.state === wanted) && need.every((l) => i.labels.includes(l)))
    .map(([, i]) => i)
    .sort((a, b) => b.number - a.number);
  const pages = [];

  for (let i = 0; i < Math.max(1, all.length); i += 100)
    pages.push(
      all.slice(i, i + 100).map((i) => ({
        number: i.number,
        title: i.title,
        state: i.state,
        user: { login: i.user },
        labels: i.labels.map((name) => ({ name })),
        ...(i.pull ? { pull_request: { url: "x" } } : {}),
      })),
    );

  out(pages);
}

const milestonesMatch =
  rest.length === 3 && rest[0] === "--paginate" && rest[1] === "--slurp"
    ? /^repos\/([^/]+\/[^/]+)\/milestones\?state=all&per_page=100$/.exec(rest[2]!)
    : null;

if (milestonesMatch) out([state.milestones?.[milestonesMatch[1]!] ?? []]);

const labelsMatch =
  rest.length === 3 && rest[0] === "--paginate" && rest[1] === "--slurp"
    ? /^repos\/([^/]+\/[^/]+)\/labels\?per_page=100$/.exec(rest[2]!)
    : null;

/** A repo's labels: the ones set for it, else every label its issues carry. */
const repoLabels = (repo: string) =>
  state.repoLabels?.[repo] ?? [
    ...new Set(Object.entries(state.issues).flatMap(([key, i]) => (key.startsWith(`${repo}#`) ? i.labels : []))),
  ];

if (labelsMatch) {
  const all = repoLabels(labelsMatch[1]!);
  const pages = [];

  for (let i = 0; i < Math.max(1, all.length); i += 100) pages.push(all.slice(i, i + 100).map((name) => ({ name })));

  out(pages);
}

const newLabel =
  rest.length === 5 && rest[0] === "-X" && rest[1] === "POST" && rest[3] === "--input"
    ? /^repos\/([^/]+\/[^/]+)\/labels$/.exec(rest[2]!)
    : null;

if (newLabel) {
  const repo = newLabel[1]!;
  const { name } = JSON.parse(readFileSync(0, "utf8")) as { name?: string };
  const all = repoLabels(repo);

  // GitHub names labels without case: `type/bug` already exists where `Type/Bug` does.
  if (!name || all.some((l) => l.toLowerCase() === name.toLowerCase())) die(1, "gh: Validation Failed (HTTP 422)");

  state.repoLabels = { ...state.repoLabels, [repo]: [...all, name] };
  save();
  out({ name });
}

if (
  rest.length === 5 &&
  rest[0] === "-X" &&
  rest[1] === "POST" &&
  /^repos\/[^/]+\/[^/]+\/issues$/.test(rest[2]!) &&
  rest[3] === "--input"
) {
  const repo = rest[2]!.slice(6, -7);
  const input = JSON.parse(readFileSync(0, "utf8")) as { title?: string; body?: string; labels?: string[]; assignees?: string[] };

  if (!input.title) die(1, "gh: Validation Failed (HTTP 422)");

  if (state.refuseCreate) die(1, "gh: Issues are disabled for this repo (HTTP 410)");

  // GitHub creates a label it does not know; lathe must refuse one before asking.
  const unknown = (input.labels ?? []).filter((l) => !repoLabels(repo).includes(l));

  if (unknown.length > 0) die(1, `fake gh: lathe asked for labels the repo does not have: ${unknown.join(", ")}`);

  if ((input.assignees ?? []).some((a) => !assignable(repo).includes(a))) die(1, "gh: Validation Failed (HTTP 422)");

  const numbers = Object.keys(state.issues)
    .filter((k) => k.startsWith(`${repo}#`))
    .map((k) => Number(k.split("#")[1]));
  const number = Math.max(0, ...numbers) + 1;

  state.issues[`${repo}#${number}`] = {
    number,
    title: input.title,
    state: "open",
    user: state.login,
    body: input.body ?? "",
    labels: state.dropLabels ? [] : (input.labels ?? []),
    comments: [],
    ...(input.assignees && !state.dropAssignees ? { assignees: input.assignees } : {}),
  };
  save();
  out({
    number,
    html_url: `https://${state.host}/${repo}/issues/${number}`,
    labels: state.issues[`${repo}#${number}`]!.labels.map((name) => ({ name })),
    assignees: (state.issues[`${repo}#${number}`]!.assignees ?? []).map((login) => ({ login })),
  });
}

die(1, `unknown call ${JSON.stringify(argv)} for fake gh`);

/**
 * A compare from what was pushed, as GitHub answers one, when FAKE_GH_BARE names the bare repo the tests push to:
 * the base's last commit and the files from where the head left it; nothing when either is not there.
 */
function pushed(base: string, head: string): { sha: string; behindBy: number; files: { filename: string }[] } | undefined {
  const bare = process.env.FAKE_GH_BARE;

  if (!bare) return undefined;

  const run = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: bare, encoding: "utf8" });

    return r.status === 0 ? r.stdout.trim() : undefined;
  };

  const sha = run("rev-parse", "--verify", "--quiet", `refs/heads/${base}`);
  const point = sha && run("merge-base", sha, head);
  const names = point && run("diff", "--name-only", "--no-renames", `${point}..${head}`);

  if (!sha || names === undefined) return undefined;

  return {
    sha,
    behindBy: 0,
    files: names
      .split("\n")
      .filter(Boolean)
      .map((filename) => ({ filename })),
  };
}
