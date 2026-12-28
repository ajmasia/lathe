import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git } from "./helpers.ts";
import { cycle, issueOf, prBody } from "./harness.ts";

type T = Parameters<typeof cycle>[0];

/**
 * lth's part of the Risk section, added under the author's own (#38), for a change to these top-level files,
 * which share the `(root)` line: tier 2, as the harness makes every file sensitive.
 */
export const RISK = (...files: string[]) =>
  `\n**Tier 2**: sensitive paths (risk.tier2): ${files.join(", ")}.\n\n- \`(root)\`: ${files.map((f) => `\`${f}\``).join(", ")}\n`;

export const BRANCH = "feat/6-github-on-the-contract";

export const SHA = "f".repeat(40);

/** Issue 6, and issue 7 to stack on it. */
const twoIssues = () => [issueOf(), { ...issueOf(), id: "7", title: "Stacked work", url: "https://github.com/owner/repo/issues/7" }];

/** Commits files on the base before any task starts, and pushes them: what the repo already has. */
export function onBase(c: ReturnType<typeof cycle>, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(c.repo, path)), { recursive: true });
    writeFileSync(join(c.repo, path), text);
    git(c.repo, c.env, "add", path);
  }

  git(c.repo, c.env, "commit", "-q", "-m", "chore: the repo's own files");
  git(c.repo, c.env, "push", "-q", "origin", "main");
  git(c.repo, c.env, "fetch", "-q", c.bare, "main:refs/remotes/origin/main");
}

/** A task in review, its pull request opened by lth. */
export function inReview(t: T) {
  const c = cycle(t, twoIssues());

  c.ready();

  const { hash } = c.pr().data;

  assert.equal(c.pr({ approve: hash }).code, 0);

  const merge = (base?: string) => Object.assign(c.mem.pulls[0]!, { state: "merged" }, base ? { base } : {});

  return { ...c, merge };
}

/** Task 7 stacked on task 6, built, judged, reviewed and pushed: its preview. */
export function stackedPreview(c: ReturnType<typeof inReview>, before: () => void = () => undefined) {
  assert.equal(c.start("7", "6").data.task.base, BRANCH);
  before();
  c.commit("c.txt", "c\n");
  c.criteria("7");
  c.move("7", "aligned", "building", "built");
  c.judge({}, "7");
  c.review("code", [], {}, {}, "7");
  c.review("security", [], {}, {}, "7");
  c.push();

  return () => c.pr({ title: "feat(forge): stacked", body: prBody("7") });
}

/** A pull request opened by hand for task 6's branch, carrying what was pushed. */
export const byHand = (c: ReturnType<typeof cycle>) =>
  c.mem.pulls.push({
    number: "55",
    url: "u",
    state: "open",
    head: BRANCH,
    base: "main",
    headSha: git(c.repo, c.env, "rev-parse", `refs/remotes/origin/${BRANCH}`),
    title: "t",
    body: "b",
    draft: false,
    assignee: "",
  });

/** Task 6 in review, back to building for a CI fix: a new commit, built and pushed. */
export function ciFix(t: T) {
  const c = inReview(t);

  c.move("6", "building");
  c.commit("b.txt", "b\n", "fix(forge): the failing check");
  c.move("6", "built");
  c.push();

  return c;
}

/** Task 7 stacked on task 6 with its pull request open, then 6 merged onto `base`. */
export function stackedOpen(t: T, base = "main") {
  const c = inReview(t);
  const preview = stackedPreview(c);

  assert.equal(preview().code, 3);
  assert.equal(preview().data.base, BRANCH);
  assert.equal(c.pr({ title: "feat(forge): stacked", body: prBody("7"), approve: preview().data.hash }).code, 0);
  c.merge(base);

  return { ...c, stacked: c.mem.pulls[1]! };
}

/** The pull request's commit red for `cause`, read by lth pr checks, then a new commit pushed in answer to it. */
export function answerRed(c: ReturnType<typeof inReview>, cause: "stale-base" | "unknown" | "red-on-base", n: number) {
  const head = c.mem.pulls[0]!.headSha;
  const base = "c".repeat(40);

  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  c.mem.checks[base] = cause === "red-on-base" ? [{ name: "test", state: "failure" }] : [];
  c.mem.bases.main = { baseSha: base, behindBy: cause === "stale-base" ? 1 : 0 };
  assert.equal(c.checks().data.cause, cause);

  c.commit(`answer-${n}.txt`, `${n}\n`);
  assert.equal(c.push().code, 0);
  c.mem.pulls[0]!.headSha = c.head();
}

/** The task's `pushed` events, in order. */
export const pushes = (c: ReturnType<typeof inReview>) =>
  c
    .events()
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((e) => e.event === "pushed");

export const QUEUED = "\n- [queue] Name the flag --all or --every? — Proposal: --all, as git does\n";
