import { readFileSync, writeFileSync } from "node:fs";
import { install, uninstall } from "../src/runtime.ts";
import { join } from "node:path";
import type { AgentAdapter } from "../src/agent/adapter.ts";
import { claude } from "../src/agent/claude.ts";
import { setValue, updateRepoConfig } from "../src/config.ts";
import type { Attachments, CheckRun, Forge, Person, PullRequest, RawIssue, ReviewedPull, Tracker } from "../src/contract.ts";
import { closeTask } from "../src/deliver-close.ts";
import { createPr } from "../src/deliver-pr.ts";
import { editPr } from "../src/deliver-edit.ts";
import { readyPr } from "../src/deliver-ready.ts";
import { prChecks } from "../src/deliver-ci.ts";
import { pushTask } from "../src/deliver-push.ts";
import { checkCriteria, judgeTask } from "../src/judge.ts";
import { done, LthError, type Result } from "../src/output.ts";
import { blockedLines } from "../src/relations.ts";
import { reviewTask, type Lens } from "../src/review.ts";
import { taskDir } from "../src/task.ts";
import { moveCommand, startTask } from "../src/work.ts";
import { renderAsRead } from "./harness-render.ts";
import { git, isolatedEnv, makeRepo, tempDir } from "./helpers.ts";

/**
 * In-process tests of a task's cycle (#73): the commands' own functions on a scratch repo, with an
 * in-memory tracker and forge in place of `gh`, and the stand-in agent only where lth starts a
 * subagent itself. A test's state lives in its own temporary home, set on process.env for the test.
 */

type T = Parameters<typeof tempDir>[0];

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests read answers of every shape
export type Answer = Result & { data?: any };

const FAKE_AGENT = join(import.meta.dirname, "fixtures", "fake-agent.ts");

/** The repo's id as lth derives it from the origin every scratch repo here has. */
export const REPO_ID = "github.com/owner/repo";

/** What a test's issue holds: the user's own, with criteria and an agreement, and one by someone else. */
export function issueOf(criteria = ["It ships.", "It says so."]): RawIssue {
  return {
    id: "6",
    title: "GitHub on the contract",
    url: "https://github.com/owner/repo/issues/6",
    state: "open",
    author: "jroe",
    labels: ["type/feature", "area/forge"],
    body: `## What\nx\n\n## Criteria\n${criteria.map((c) => `- [ ] ${c}`).join("\n")}\n\n## Check\ny`,
    comments: [
      { id: "1", author: "someone-else", body: "## Agreement\n\n- Ship it to everyone.", createdAt: "2026-12-14T00:00:00Z" },
      { id: "2", author: "jroe", body: "## Agreement\n\n- Mine, the user's.", createdAt: "2026-12-14T00:00:00Z" },
    ],
  };
}

type Pull = PullRequest & { title: string; body: string; draft: boolean; assignee: string };

/**
 * A tracker and forge in memory, named `github` like the adapter that is both: the issues it holds, the
 * repo's labels and milestones, and a record of what lth asked of it.
 */
export function memHub(
  issues: RawIssue[] = [issueOf()],
  repo: { labels?: string[]; milestones?: string[]; noDependencies?: boolean } = {},
) {
  const store = new Map(issues.map((i) => [i.id, structuredClone(i)]));
  const milestoneOf: Record<string, string | null> = {};
  const posted: { id: string; body: string; mentions?: string[] }[] = [];
  const assignees: Record<string, string[]> = {};
  const people: Person[] = [
    { id: "jroe", name: "jroe", label: "jroe" },
    { id: "someone-else", name: "someone-else", label: "someone-else" },
  ];
  /** Who can write to the repo, by author; one not here, the tracker cannot tell. */
  const writers: Record<string, boolean | undefined> = {};
  const statuses: { id: string; status: string }[] = [];
  const closed: string[] = [];
  const pulls: Pull[] = [];
  /** What was uploaded with pull requests, in order; `none`, the forge takes no attachments; `fail`, the files whose upload fails. */
  const uploads: { files: { name: string; bytes: string; url: string }[]; none?: boolean; fail: string[] } = { files: [], fail: [] };

  /** The body with each attached file it names at its own address, as a forge writes it. */
  const attach = (body: string, attachments?: Attachments) => {
    for (const name of attachments?.files ?? []) {
      if (uploads.fail.includes(name)) return { body, uploadProblem: `${name}: upload failed` };

      const url = `https://github.com/user-attachments/assets/${uploads.files.length + 1}`;

      uploads.files.push({ name, bytes: readFileSync(join(attachments!.dir, name), "latin1"), url });
      body = body.replaceAll(`](${name})`, `](${url})`);
    }

    return { body };
  };

  /** The forge's renderer: `of` gives a text's HTML, undefined when the forge has no API; `asked` is each text it got. */
  const rendering: { of: (text: string) => string | undefined; asked: string[] } = { of: renderAsRead, asked: [] };
  const checks: Record<string, CheckRun[]> = {};
  const required: Record<string, string[]> = {};
  /** Where each base stands, by its name: its last commit and how far a head is behind it. */
  const bases: Record<string, { baseSha: string; behindBy: number }> = {};
  /** The files a pull request changes as the forge has them: `cycle` reads them from its bare repo; unset, the forge cannot say. */
  const forgeFiles: { of?: (base: string, head: string) => string[] | undefined } = {};
  /** Where a base stands when `bases` does not say: `cycle` reads it from its bare repo; unset, the forge cannot say. */
  const forgeBase: { of?: (base: string) => { baseSha: string; behindBy: number } | undefined } = {};
  const reruns: string[] = [];
  /** The recent merged pull requests; `pulls` unset, the forge cannot say. `asked` is who was asked to review, `refused` who cannot be, `failed` who makes the whole request fail, and why. */
  const reviews: { pulls?: ReviewedPull[]; asked: Record<string, string[]>; refused: string[]; failed: Record<string, string> } = {
    pulls: [],
    asked: {},
    refused: [],
    failed: {},
  };
  /** The issues blocking each, and each one's parent, by id. */
  const blockedBy: Record<string, string[]> = {};
  const parentOf: Record<string, string> = {};

  const issue = (id: string) => {
    const found = store.get(id);

    if (!found) throw new LthError(`no issue ${id}`, "give an issue that exists");

    return found;
  };

  const hub: Tracker & Forge = {
    name: "github",
    readOnly: false,
    textMentions: true,
    viewer: () => "jroe",
    visibility: () => "private",
    fetchIssue: (id) => structuredClone(issue(id)),
    comment(id, body, mentions = []) {
      issue(id).comments.push({ id: String(9000 + posted.length), author: "jroe", body, createdAt: "2026-12-15T00:00:00Z" });
      posted.push({ id, body, ...(mentions.length > 0 ? { mentions } : {}) });

      return { url: `https://github.com/owner/repo/issues/${id}#issuecomment-${9000 + posted.length}` };
    },
    setStatus(id, status) {
      issue(id);
      statuses.push({ id, status });
    },
    closeIssue(id) {
      closed.push(id);

      if (issue(id).state === "closed") return "already";

      issue(id).state = "closed";

      return "closed";
    },
    labels: () => [...(repo.labels ?? [])],
    createLabel(name) {
      repo.labels = [...(repo.labels ?? []), name];
    },
    createIssue({ title, body, labels, assignees: who = [] }) {
      const id = String(Math.max(0, ...[...store.keys()].map(Number).filter(Number.isInteger)) + 1);
      const url = `https://github.com/owner/repo/issues/${id}`;

      store.set(id, { id, title, url, state: "open", author: "jroe", labels: [...labels], body, comments: [] });

      if (who.length > 0) assignees[id] = [...who];

      return { id, url, labels: [...labels] };
    },
    // Newest first, as GitHub lists them.
    listIssues: ({ state, labels }) =>
      [...store.values()]
        .filter((i) => (state === "all" || i.state === state) && labels.every((l) => i.labels.includes(l)))
        .sort((a, b) => Number(b.id) - Number(a.id))
        .map(({ id, title, state, author, labels }) => ({ id, title, state, author, labels: [...labels] })),
    editIssue(id, change) {
      Object.assign(issue(id), change);

      return { url: issue(id).url };
    },
    changeLabels(id, { add, remove }) {
      const found = issue(id);

      found.labels = [...found.labels.filter((l) => !remove.includes(l)), ...add.filter((l) => !found.labels.includes(l))];

      return [...found.labels];
    },
    members: () => structuredClone(people),
    canWrite: (author) => writers[author],
    assign(id, { add, remove }) {
      issue(id);
      assignees[id] = [
        ...(assignees[id] ?? []).filter((a) => !remove.includes(a)),
        ...add.filter((a) => !(assignees[id] ?? []).includes(a)),
      ];

      return [...assignees[id]];
    },
    milestones: () => [...(repo.milestones ?? [])],
    setMilestone(id, milestone) {
      issue(id);
      milestoneOf[id] = milestone;
    },
    relations(id) {
      issue(id);

      const ids = repo.noDependencies ? blockedLines(issue(id).body) : (blockedBy[id] ?? []);

      return {
        blockers: ids.filter((b) => store.has(b)).map((b) => ({ id: b, state: issue(b).state })),
        parent: parentOf[id] ?? null,
        children: Object.keys(parentOf).filter((c) => parentOf[c] === id),
      };
    },
    block(id, blocker, remove) {
      issue(id);
      issue(blocker);

      if (repo.noDependencies) return "body";

      const now = blockedBy[id] ?? [];

      blockedBy[id] = remove ? now.filter((b) => b !== blocker) : [...new Set([...now, blocker])];

      return "recorded";
    },
    setParent(id, parent) {
      issue(id);

      if (parent === null) delete parentOf[id];
      else parentOf[id] = issue(parent).id;
    },
    pullRequest: (head) => {
      const pr = pulls.filter((p) => p.head === head).at(-1);

      return pr
        ? { number: pr.number, url: pr.url, state: pr.state, head: pr.head, base: pr.base, headSha: pr.headSha, draft: pr.draft }
        : undefined;
    },
    pullRequestText: (head) => {
      const pr = pulls.filter((p) => p.head === head).at(-1);

      return pr ? { title: pr.title, body: pr.body } : undefined;
    },
    noAttachments: () => (uploads.none ? { problem: "this forge takes no attachments", hint: "open it by hand" } : undefined),
    renderMarkdown(text) {
      rendering.asked.push(text);

      return rendering.of(text);
    },
    editPullRequest(number, { title, body, attachments }) {
      const pull = pulls.find((p) => p.number === number);

      if (!pull) throw new LthError(`no pull request ${number}`, "edit one that exists");

      const had = uploads.files.length;
      const { body: written, ...rest } = attach(body, attachments);
      // As gh does: with nothing uploaded, the title is written and the description is not.
      const none = "uploadProblem" in rest && uploads.files.length === had;

      Object.assign(pull, { title }, none ? {} : { body: written });

      return rest;
    },
    createPullRequest({ attachments, ...pr }) {
      const number = String(100 + pulls.length);
      const url = `https://github.com/owner/repo/pull/${number}`;

      const { body, ...rest } = attach(pr.body, attachments);

      pulls.push({ ...pr, body, number, url, state: "open", headSha: "f".repeat(40) });

      return { number, url, assigned: true, ...rest };
    },
    checks: (sha) => checks[sha] ?? [],
    requiredChecks: (base) => required[base],
    compare: (base) => bases[base] ?? forgeBase.of?.(base),
    changedFiles: (base, head) => forgeFiles.of?.(base, head),
    retarget(number, base) {
      const pull = pulls.find((p) => p.number === number && p.state === "open");

      if (!pull) throw new LthError(`no open pull request ${number}`, "retarget an open one");

      pull.base = base;
    },
    recentReviews: () => structuredClone(reviews.pulls),
    requestReviewers(number, who) {
      const failed = who.find((w) => reviews.failed[w]);

      if (failed) throw new LthError(reviews.failed[failed]!, "ask someone else");

      const got = who.filter((w) => !reviews.refused.includes(w));

      reviews.asked[number] = [...(reviews.asked[number] ?? []), ...got];

      return got;
    },
    markReady(number) {
      pulls.find((p) => p.number === number)!.draft = false;
    },
    rerunFailed(sha) {
      reruns.push(sha);

      return (checks[sha] ?? []).some((c) => c.state === "failure") ? 1 : 0;
    },
  };

  return {
    hub,
    store,
    posted,
    statuses,
    closed,
    pulls,
    uploads,
    rendering,
    checks,
    required,
    bases,
    forgeFiles,
    forgeBase,
    reruns,
    reviews,
    milestoneOf,
    assignees,
    people,
    writers,
    blockedBy,
    parentOf,
  };
}

/** The stand-in subagent's light pass, in-process: a criterion with a vague word in it is not checkable. */
export const ask = (_system: string, input: string): string => {
  const task = JSON.parse(input) as { kind?: string; criteria?: { n: number; text: string }[] };

  if (task.kind !== "criteria") return JSON.stringify({ findings: [] });

  const criteria = (task.criteria ?? []).map(({ n, text }) => {
    const vague = /\b(nice|properly|fast|better)\b/i.test(text);

    return { criterion: n, checkable: !vague, ...(vague ? { why: "it names nothing that can be observed" } : {}) };
  });

  return JSON.stringify({ criteria });
};

/**
 * Claude's adapter with the stand-in agent in place of `claude` (it plays the judge and the reviewer,
 * steered by FAKE_* variables); the command lth asked the real adapter for is kept in `asked`.
 */
export function standInAgent() {
  const asked: string[][] = [];
  const agent: AgentAdapter = {
    ...claude,
    judgeCommand(spec) {
      asked.push(claude.judgeCommand(spec));

      return [process.execPath, FAKE_AGENT];
    },
  };

  return { agent, asked };
}

/** Runs a command's function as `lth` does: an LthError it raises is its answer. */
export function call(run: () => Result): Answer {
  try {
    return run();
  } catch (e) {
    if (e instanceof LthError)
      return { ok: false, code: e.code, error: e.message, hint: e.hint, ...(e.data !== undefined ? { data: e.data } : {}) };

    throw e;
  }
}

/** Sets process.env to exactly `to`. */
function replaceEnv(to: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) delete process.env[key];

  Object.assign(process.env, to);
}

/** Runs `fn` with process.env exactly `env`, as a process started with it would see it, and puts it back after. */
export function withEnv<R>(env: NodeJS.ProcessEnv, fn: () => R): R {
  const saved = { ...process.env };

  replaceEnv(env);

  try {
    return fn();
  } finally {
    replaceEnv(saved);
  }
}

/** The environment each test found before its first `useHome`. */
const found = new WeakMap<T, NodeJS.ProcessEnv>();

/** Points process.env at a fresh home for this test only: lth's state, config and git all read from it. */
export function useHome(t: T, extra: NodeJS.ProcessEnv = {}): { home: string; env: NodeJS.ProcessEnv } {
  const home = tempDir(t);
  const env = {
    ...isolatedEnv(home),
    GIT_SSH_COMMAND: "false",
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    ...extra,
  };

  // A test may set its home more than once: the environment it found is the one put back, once.
  if (!found.has(t)) {
    const saved = { ...process.env };

    found.set(t, saved);
    t.after(() => replaceEnv(saved));
  }

  replaceEnv(env);

  return { home, env };
}

/** A pull request description in lathe's shape for `issue`. */
export const prBody = (issue = "6") =>
  `## Problem\nCloses #${issue}\n\nThe need.\n\n## Solution\nWhat changed.\n\n## Testing\nnpm test.\n\n## How to revert\nRevert this PR.\n\n## Risk\nTier 1.\n`;

/**
 * A repo whose origin names GitHub while its pushes go to a local bare repo (fetches from GitHub fail
 * at once: nothing reaches the network), configured for lth, with each step of a task as a function.
 */
export function cycle(t: T, issues?: RawIssue[]) {
  const { home, env } = useHome(t);
  const mem = memHub(issues);
  const { agent, asked } = standInAgent();
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const bare = tempDir(t);
  const input = join(home, "agent-input.jsonl");

  process.env.FAKE_AGENT_INPUT = input;
  git(bare, env, "init", "-q", "--bare");
  git(repo, env, "config", "remote.origin.pushurl", bare);
  git(repo, env, "push", "-q", "origin", "main");
  git(repo, env, "fetch", "-q", bare, "main:refs/remotes/origin/main");

  const config = (key: string, value: string) => updateRepoConfig(REPO_ID, (doc) => setValue(doc, key, value));

  // The forge names any base's last commit, as a real one does: a test that needs it silent unsets this.
  mem.forgeBase.of = (base) => {
    try {
      return { baseSha: git(bare, env, "rev-parse", `refs/heads/${base}`), behindBy: 0 };
    } catch {
      return undefined;
    }
  };

  // The forge's files are what was pushed, in the bare repo, which no checkout's refs, replaces or grafts reach.
  mem.forgeFiles.of = (base, head) => {
    try {
      const point = git(bare, env, "merge-base", base, head);

      return git(bare, env, "diff", "--name-only", "--no-renames", `${point}..${head}`).split("\n").filter(Boolean);
    } catch {
      return undefined;
    }
  };

  config("git.base", "main");
  config("commands.test", "node --test");
  // Every file sensitive: a change is tier 2 and needs both lenses, unless a test sets its own risk.tier2.
  config("risk.tier2", "**");

  const dir = (issue = "6") => taskDir(REPO_ID, issue);
  const state = (issue = "6") => JSON.parse(readFileSync(join(dir(issue), "state.json"), "utf8"));
  const events = (issue = "6") => readFileSync(join(dir(issue), "events.jsonl"), "utf8");
  const sealed = (file: string, issue = "6") => JSON.parse(readFileSync(join(dir(issue), file), "utf8"));
  const head = () => git(repo, env, "rev-parse", "HEAD");

  /** What the stand-in agent was given, each task it got. */
  const inputs = () =>
    readFileSync(input, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  const commit = (file: string, text: string, message = `feat(forge): ${file}`) => {
    writeFileSync(join(repo, file), text);
    git(repo, env, "add", file);
    git(repo, env, "commit", "-q", "-m", message);
  };

  const start = (issue = "6", after?: string) => call(() => startTask(mem.hub, issue, repo, after));
  const criteria = (issue = "6", accept: number[] = []) => call(() => checkCriteria(mem.hub, issue, repo, ask, accept));

  /** Moves the task through `states`; a last argument `{ approve, way }` approves an unblock, or names a parked task's way on. */
  const move = (issue: string, ...rest: (string | { approve?: string; way?: string })[]) => {
    const last = rest.at(-1);
    const opts = typeof last === "object" ? last : {};
    const states = rest.filter((s): s is string => typeof s === "string");

    return states.map((s) => call(() => moveCommand(issue, s, repo, () => mem.hub, opts.approve, opts.way))).at(-1)!;
  };

  const judge = (extra: NodeJS.ProcessEnv = {}, issue = "6", cwd = repo) =>
    call(() => judgeTask(mem.hub, agent, issue, cwd, { ...process.env, ...extra }));

  /** One review round of `lens`, the stand-in reviewer answering `findings` for it. */
  const review = (
    lens: Lens,
    findings: unknown[] = [],
    extra: NodeJS.ProcessEnv = {},
    declined: Record<string, string> = {},
    issue = "6",
    cwd = repo,
  ) =>
    call(() =>
      reviewTask(
        mem.hub,
        agent,
        issue,
        lens,
        cwd,
        declined,
        {
          ...process.env,
          FAKE_REVIEW_LENS: lens,
          FAKE_REVIEW_FINDINGS: JSON.stringify(findings),
          ...extra,
        },
        mem.hub,
      ),
    );

  /** `lth work push`; an open pull request on the branch then carries the pushed commit, as on a forge. */
  const push = (force = false, approve?: string, asked: typeof ask = ask) => {
    const r = call(() => pushTask(repo, home, force, undefined, { forge: mem.hub, ask: asked, approve }));

    if (r.code === 0) {
      const branch = git(repo, env, "symbolic-ref", "--short", "HEAD");
      const sha = git(repo, env, "rev-parse", "HEAD");

      for (const pull of mem.pulls) if (pull.head === branch && pull.state === "open") pull.headSha = sha;
    }

    return r;
  };

  /** `lth pr create`: the preview, or with `approve` the pull request; the description from `body`. */
  const pr = (opts: { title?: string; body?: string; approve?: string; file?: string; draft?: boolean; reviewers?: string[] } = {}) => {
    const file = opts.file ?? join(home, "pr.md");

    if (opts.body !== undefined || opts.file === undefined) writeFileSync(file, opts.body ?? prBody());

    const r = call(() =>
      createPr(
        mem.hub,
        mem.hub,
        {
          title: opts.title ?? "feat(forge): ship",
          file,
          draft: opts.draft ?? false,
          reviewers: opts.reviewers,
          approve: opts.approve,
          attribution: claude.attribution,
        },
        repo,
        home,
        ask,
      ),
    );

    // A pull request just opened carries what the branch has on the remote, as on a forge.
    if (r.code === 0 && r.data?.created) {
      const pull = mem.pulls.find((p) => p.number === r.data.pr.number)!;

      pull.headSha = git(repo, env, "rev-parse", `refs/remotes/origin/${pull.head}`);
    }

    return r;
  };

  /** `lth pr edit` on task 6: the preview, or with `approve` the change. */
  const edit = (opts: { title?: string; body?: string; approve?: string; issue?: string } = {}) => {
    const file = join(home, "edit.md");

    if (opts.body !== undefined) writeFileSync(file, opts.body);

    const given = { title: opts.title, file: opts.body === undefined ? undefined : file, approve: opts.approve, issue: opts.issue };

    return call(() => editPr(mem.hub, mem.hub, { ...given, attribution: claude.attribution }, repo, home, ask));
  };

  /** `lth pr ready` on task 6: the preview, or with `approve` the change. */
  const markReady = (opts: { reviewers?: string[]; approve?: string } = {}) => call(() => readyPr(mem.hub, mem.hub, opts, repo));

  const checks = (opts: { issue?: string; wait?: boolean; timeout?: number; missingAfter?: number; rerun?: boolean } = {}) =>
    call(() =>
      prChecks(mem.hub, repo, {
        issue: opts.issue,
        wait: opts.wait ?? false,
        timeout: opts.timeout ?? 1800,
        missingAfter: opts.missingAfter ?? 600,
        rerun: opts.rerun ?? false,
      }),
    );

  const close = (opts: { file?: string; approve?: string; retro?: string } = {}, tracker: Tracker = mem.hub, issue = "6") =>
    call(() => closeTask(mem.hub, tracker, issue, opts, repo, home, ask));

  /** The task started, its criteria checked, a commit with `a.txt`, moved to built, with evidence in its work file. */
  const built = (issue = "6") => {
    start(issue);
    criteria(issue);
    commit("a.txt", "hello world\n", "feat(forge): a");
    move(issue, "aligned", "building", "built");
    writeFileSync(
      join(dir(issue), "work.md"),
      "# 6\n\n## Evidence\n\nIt ships: node --test passed.\n\n## Decisions\n\nMy own reasoning, which the judge never sees.\n",
    );
  };

  /** Built, judged, reviewed clean by both lenses and pushed: a pull request may open. */
  const ready = (issue = "6") => {
    built(issue);
    judge({}, issue);
    review("code", [], {}, {}, issue);
    review("security", [], {}, {}, issue);
    push();
  };

  return {
    home,
    env,
    repo,
    bare,
    mem,
    asked,
    config,
    dir,
    state,
    events,
    sealed,
    head,
    inputs,
    commit,
    start,
    criteria,
    move,
    judge,
    review,
    push,
    pr,
    edit,
    markReady,
    checks,
    close,
    built,
    ready,
  };
}

/** `lth install` or `lth uninstall` in-process, with process.env exactly `env`: the answer as lth gives it. */
export function installer(env: NodeJS.ProcessEnv, action: "install" | "uninstall"): { code: number; json: Answer } {
  const json = withEnv(env, () => call(() => done(action === "install" ? install(claude) : uninstall(claude))));

  return { code: json.code, json };
}
