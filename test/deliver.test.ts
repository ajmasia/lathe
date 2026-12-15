import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";
import { ciState, shapeProblems } from "../src/deliver.ts";

type T = Parameters<typeof tempDir>[0];

const BODY = (issue: string) =>
  `## Problem\nCloses #${issue}\n\nThe need.\n\n## Solution\nWhat changed.\n\n## Testing\nnpm test.\n\n## How to revert\nRevert this PR.\n\n## Risk\nTier 1.\n`;

/** lth's part of the Risk section, added under the author's own (#38), for a change to these top-level files. */
const RISK = (...files: string[]) => `\n**Tier 1**: code changes.\n\n${files.map((f) => `- \`${f}\`: \`${f}\``).join("\n")}\n`;

/**
 * A repo whose origin names GitHub (so the tracker is GitHub) while its pushes go to a local bare repo,
 * and fetches to GitHub fail at once: no test reaches the network.
 */
function setup(t: T, extra: Record<string, unknown> = {}) {
  const home = tempDir(t);
  const state = { ...ghState(1), visibility: { "owner/repo": "private" }, ...extra };

  state.issues["owner/repo#6"].labels = ["type/feature", "area/forge"];
  state.issues["owner/repo#6"].user = "jroe";
  state.issues["owner/repo#6"].body = "## Criteria\n- [ ] It ships.";

  const s = standIns(t, state);
  const env = {
    ...withStandIns(isolatedEnv(home), s),
    GIT_SSH_COMMAND: "false",
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const bare = tempDir(t);

  git(bare, env, "init", "-q", "--bare");
  git(repo, env, "config", "remote.origin.pushurl", bare);
  git(repo, env, "push", "-q", "origin", "main");
  git(repo, env, "fetch", "-q", bare, "main:refs/remotes/origin/main");
  lth(repo, env, "config", "set", "git.base", "main");
  lth(repo, env, "config", "set", "commands.test", "node --test");

  const gh = () => JSON.parse(readFileSync(s.stateFile, "utf8"));
  const taskLog = () =>
    readFileSync(join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "tasks", "6", "events.jsonl"), "utf8");

  return { home, env, repo, bare, gh, taskLog };
}

/** A task started, with one commit, moved to built. */
function built(t: T, extra: Record<string, unknown> = {}) {
  const ctx = setup(t, extra);
  const { env, repo } = ctx;

  lth(repo, env, "work", "start", "6");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, env, "add", "a.txt");
  git(repo, env, "commit", "-q", "-m", "feat(forge): a");

  lth(repo, env, "judge", "criteria", "6");

  for (const s of ["aligned", "building", "built"]) lth(repo, env, "work", "move", "6", s);

  lth(repo, env, "judge", "6");

  for (const lens of ["code", "security"]) lth(repo, env, "review", "6", "--lens", lens);

  return ctx;
}

test("lth work push pushes the task's branch with its upstream and moves a built task to delivering", (t) => {
  const { env, repo, bare } = built(t);
  const r = lth(repo, env, "work", "push");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.data.task.state, "delivering");
  assert.equal(r.json.data.behind, 0);
  assert.equal(git(bare, env, "rev-parse", "feat/6-github-on-the-contract"), git(repo, env, "rev-parse", "HEAD"));
});

test("a push the scanner stops publishes nothing and says what and where", (t) => {
  const { env, repo, bare, home } = built(t);

  writeFileSync(join(repo, "b.txt"), `see ${home}/notes.txt\n`);
  git(repo, env, "add", "b.txt");
  git(repo, env, "commit", "-q", "-m", "chore: b");

  const r = lth(repo, env, "work", "push");

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /would publish .*home path/);
  assert.throws(() => git(bare, env, "rev-parse", "feat/6-github-on-the-contract"));
});

test("a rewritten branch is pushed only with --force, as a lease", (t) => {
  const { env, repo } = built(t);

  lth(repo, env, "work", "push");
  git(repo, env, "commit", "-q", "--amend", "-m", "feat(forge): a, amended");

  const plain = lth(repo, env, "work", "push");

  assert.equal(plain.code, 3);
  assert.match(plain.json.hint ?? "", /lth work push --force/);
  assert.equal(lth(repo, env, "work", "push", "--force").code, 0);
});

test("a branch behind its base is pushed and reported as behind", (t) => {
  const { env, repo, bare } = built(t);

  // The base moves on the remote while the task is built.
  git(repo, env, "switch", "-q", "main");
  git(repo, env, "commit", "-q", "--allow-empty", "-m", "chore: elsewhere");
  git(repo, env, "push", "-q", "origin", "main");
  git(repo, env, "fetch", "-q", bare, "main:refs/remotes/origin/main");
  git(repo, env, "reset", "-q", "--hard", "HEAD~1");
  git(repo, env, "switch", "-q", "feat/6-github-on-the-contract");

  const r = lth(repo, env, "work", "push");

  assert.equal(r.code, 0);
  assert.equal(r.json.data.behind, 1);
  assert.match(r.json.data.note, /1 commit\(s\) behind main/);
});

test("lth pr create previews the exact title, description and branch, then opens only that, assigned, and the task is in review", (t) => {
  const { env, repo, home, gh, taskLog } = built(t);
  const file = join(home, "pr.md");

  writeFileSync(file, BODY("6"));
  lth(repo, env, "work", "push");

  const preview = lth(repo, env, "pr", "create", "--title", "feat(forge): delivery", "--body-file", file);

  assert.equal(preview.code, 3, JSON.stringify(preview.json));
  assert.equal(preview.json.data.body, BODY("6") + RISK("a.txt"));

  // The repo's own sensitive paths make it tier 2, in the very text the user approves.
  lth(repo, env, "config", "set", "risk.tier2", "docs/**, *.txt");

  const sensitive = lth(repo, env, "pr", "create", "--title", "feat(forge): delivery", "--body-file", file);

  assert.match(sensitive.json.data.body, /\*\*Tier 2\*\*: sensitive paths \(risk\.tier2\): a\.txt\./);
  assert.notEqual(sensitive.json.data.hash, preview.json.data.hash);
  lth(repo, env, "config", "set", "risk.tier2", "");
  assert.equal(preview.json.data.head, "feat/6-github-on-the-contract");
  assert.equal(preview.json.data.base, "main");
  assert.equal(gh().pulls, undefined, "nothing opened by a preview");

  const opened = lth(
    repo,
    env,
    "pr",
    "create",
    "--title",
    "feat(forge): delivery",
    "--body-file",
    file,
    "--approve",
    preview.json.data.hash,
  );
  const pr = gh().pulls["owner/repo"][0];

  assert.equal(opened.code, 0, JSON.stringify(opened.json));
  assert.equal(opened.json.data.task.state, "in_review");
  assert.equal(pr.title, "feat(forge): delivery");
  assert.equal(pr.body, BODY("6") + RISK("a.txt"));
  assert.deepEqual(pr.assignees, ["jroe"]);
  assert.match(taskLog(), /"event":"pr-opened"/);
  assert.equal(lth(repo, env, "pr", "create", "--title", "feat(forge): delivery", "--body-file", file).json.data.created, false);
});

test("a description changed after its preview opens nothing", (t) => {
  const { env, repo, home, gh } = built(t);
  const file = join(home, "pr.md");

  writeFileSync(file, BODY("6"));
  lth(repo, env, "work", "push");

  const { hash } = lth(repo, env, "pr", "create", "--title", "feat(forge): delivery", "--body-file", file).json.data;

  writeFileSync(file, BODY("6") + "\nOne more line.\n");

  const r = lth(repo, env, "pr", "create", "--title", "feat(forge): delivery", "--body-file", file, "--approve", hash);

  assert.equal(r.code, 3);
  assert.equal(gh().pulls, undefined);
});

test("a pull request out of lathe's shape is refused before any preview, naming what is missing", (t) => {
  const { env, repo, home } = built(t);
  const file = join(home, "pr.md");

  writeFileSync(file, "## Problem\nThe need.\n\nGenerated with [Claude Code](https://claude.com)\n");
  lth(repo, env, "work", "push");

  const r = lth(repo, env, "pr", "create", "--title", "Delivery for lathe", "--body-file", file);

  assert.equal(r.code, 3);
  assert.equal(r.json.data.hash, undefined);
  assert.match(r.json.error ?? "", /Conventional Commits/);
  assert.match(r.json.error ?? "", /## Solution/);
  assert.match(r.json.error ?? "", /Closes #6/);
  assert.match(r.json.error ?? "", /AI attribution/);
});

test("a pull request needs its branch pushed first", (t) => {
  const { env, repo, home } = built(t);
  const file = join(home, "pr.md");

  writeFileSync(file, BODY("6"));

  const r = lth(repo, env, "pr", "create", "--title", "feat(forge): delivery", "--body-file", file);

  assert.equal(r.code, 3);
  assert.match(r.json.hint ?? "", /lth work push/);
});

test("CI is typed: a failure, a pending check, a required check not reported, none, and green", () => {
  const ok = { name: "test", state: "success" as const };

  assert.deepEqual(ciState([ok, { name: "lint", state: "failure" }], ["test"]).state, "failing");
  assert.deepEqual(ciState([ok, { name: "lint", state: "pending" }], []).state, "pending");
  assert.deepEqual(ciState([ok], ["test", "e2e"]), { state: "missing", missing: ["e2e"] });
  assert.deepEqual(ciState([], []).state, "none");
  assert.deepEqual(ciState([ok, { name: "docs", state: "skipped" }], ["test"]).state, "green");
});

/** A task in review, its pull request opened by lth. */
function inReview(t: T, extra: Record<string, unknown> = {}) {
  const ctx = built(t, extra);
  const { env, repo, home } = ctx;
  const file = join(home, "pr.md");

  writeFileSync(file, BODY("6"));
  lth(repo, env, "work", "push");

  const { hash } = lth(repo, env, "pr", "create", "--title", "feat(forge): delivery", "--body-file", file).json.data;

  lth(repo, env, "pr", "create", "--title", "feat(forge): delivery", "--body-file", file, "--approve", hash);

  return ctx;
}

const setChecks = (file: string, runs: unknown[], protection?: string[]) => {
  const state = JSON.parse(readFileSync(file, "utf8"));

  state.checkRuns = { ["f".repeat(40)]: runs };

  if (protection) state.protection = { "owner/repo@main": protection };

  writeFileSync(file, JSON.stringify(state));
};

test("lth pr checks answers green only when every required check has reported and passed", (t) => {
  const ctx = inReview(t);
  const { env, repo } = ctx;
  const stateFile = env.FAKE_GH_STATE!;

  setChecks(stateFile, [{ name: "test", status: "completed", conclusion: "success" }], ["test", "e2e"]);

  const missing = lth(repo, env, "pr", "checks");

  assert.equal(missing.code, 3);
  assert.equal(missing.json.data.state, "missing");
  assert.equal(missing.json.data.requiredFrom, "branch protection");

  setChecks(stateFile, [
    { name: "test", status: "completed", conclusion: "success" },
    { name: "e2e", status: "completed", conclusion: "success" },
  ]);

  assert.equal(lth(repo, env, "pr", "checks").code, 0);
});

test("lth pr checks --wait waits for a late required check, and gives up at the timeout", (t) => {
  const { env, repo } = inReview(t);
  const stateFile = env.FAKE_GH_STATE!;

  setChecks(stateFile, [{ name: "lint", status: "in_progress", conclusion: null }]);

  const r = lth(repo, { ...env, LTH_POLL_MS: "200" }, "pr", "checks", "--wait", "--timeout", "1");

  assert.equal(r.code, 3);
  assert.equal(r.json.data.state, "pending");
  assert.match(r.json.hint ?? "", /still running at the timeout/);
});

test("required checks come from the repo's config when the forge does not say", (t) => {
  const { env, repo } = inReview(t);

  setChecks(env.FAKE_GH_STATE!, [{ name: "test", status: "completed", conclusion: "success" }]);
  lth(repo, env, "config", "set", "forge.required_checks", "test, build");

  const r = lth(repo, env, "pr", "checks");

  assert.equal(r.json.data.state, "missing");
  assert.equal(r.json.data.requiredFrom, "config");
  assert.deepEqual(r.json.data.missing, ["build"]);
});

const merge = (file: string) => {
  const state = JSON.parse(readFileSync(file, "utf8"));

  state.pulls["owner/repo"][0].state = "closed";
  state.pulls["owner/repo"][0].merged = true;
  writeFileSync(file, JSON.stringify(state));
};

test("lth work close refuses before the merge, then closes the issue, clears its status and marks the task done, once", (t) => {
  const { env, repo, gh } = inReview(t);

  assert.equal(lth(repo, env, "work", "close", "6").code, 3);

  merge(env.FAKE_GH_STATE!);

  const first = lth(repo, env, "work", "close", "6");

  assert.equal(first.code, 0, JSON.stringify(first.json));
  assert.equal(first.json.data.issue, "closed");
  assert.equal(first.json.data.task, "done");
  assert.equal(gh().issues["owner/repo#6"].state, "closed");
  assert.ok(!gh().issues["owner/repo#6"].labels.some((l: string) => l.startsWith("status/")));

  const again = lth(repo, env, "work", "close", "6");

  assert.equal(again.json.data.issue, "already");
  assert.equal(again.json.data.task, "already done");
});

test("a closing summary goes through the preview and is posted once", (t) => {
  const { env, repo, home, gh } = inReview(t);
  const file = join(home, "summary.md");

  merge(env.FAKE_GH_STATE!);
  writeFileSync(file, "Done in the pull request.\n");

  const preview = lth(repo, env, "work", "close", "6", "--summary-file", file);

  assert.equal(preview.code, 3);
  assert.match(preview.json.hint ?? "", /lth work close '6' --summary-file .* --approve/);
  assert.equal(gh().issues["owner/repo#6"].state, "open");

  const hash = preview.json.data.hash;

  assert.equal(lth(repo, env, "work", "close", "6", "--summary-file", file, "--approve", hash).json.data.summary, "posted");
  assert.equal(lth(repo, env, "work", "close", "6", "--summary-file", file, "--approve", hash).json.data.summary, "already");
  assert.equal(gh().issues["owner/repo#6"].comments.filter((c: { body: string }) => c.body === "Done in the pull request.\n").length, 1);
});

test("the shape check names each missing part", () => {
  assert.deepEqual(shapeProblems("feat(x): y", BODY("6"), "Closes #6"), []);
  assert.equal(shapeProblems("feat(x): y", BODY("6"), "Closes #7").length, 1);
  assert.match(shapeProblems("feat: " + "x".repeat(120), BODY("6"), "Closes #6")[0]!, /at most 100/);
});

test("a stacked task's pull request targets its parent's branch and starts with the parent's pull request", (t) => {
  const { env, repo, home } = inReview(t);
  const state = JSON.parse(readFileSync(env.FAKE_GH_STATE!, "utf8"));

  state.issues["owner/repo#7"] = { ...state.issues["owner/repo#6"], number: 7, title: "Stacked work", comments: [] };
  writeFileSync(env.FAKE_GH_STATE!, JSON.stringify(state));

  const started = lth(repo, env, "work", "start", "7", "--after", "6");

  assert.equal(started.code, 0, JSON.stringify(started.json));
  assert.equal(started.json.data.task.base, "feat/6-github-on-the-contract");

  writeFileSync(join(repo, "c.txt"), "c\n");
  git(repo, env, "add", "c.txt");
  git(repo, env, "commit", "-q", "-m", "feat(forge): c");

  lth(repo, env, "judge", "criteria", "7");

  for (const s of ["aligned", "building", "built"]) lth(repo, env, "work", "move", "7", s);

  lth(repo, env, "judge", "7");

  for (const lens of ["code", "security"]) lth(repo, env, "review", "7", "--lens", lens);

  lth(repo, env, "work", "push");

  const file = join(home, "pr7.md");

  writeFileSync(file, BODY("7"));

  const preview = lth(repo, env, "pr", "create", "--title", "feat(forge): stacked", "--body-file", file);

  assert.equal(preview.code, 3, JSON.stringify(preview.json));
  assert.equal(preview.json.data.base, "feat/6-github-on-the-contract");
  assert.ok(preview.json.data.body.startsWith("Stacked on #100: merge it first.\n\n"));
});

test("a push with more unpushed commits than the scanner reads goes ahead with a warning and an event", (t) => {
  const { env, repo, taskLog } = built(t);

  for (let i = 0; i < 201; i++) git(repo, env, "commit", "-q", "--allow-empty", "-m", `chore: ${i}`);

  const r = lth(repo, env, "work", "push");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.match(r.json.data.warning, /checked only the newest unpushed commits/);
  assert.match(taskLog(), /scanner-partial/);
});

test("a push a server hook refuses keeps git's reason, not a rewrite hint", (t) => {
  const { env, repo, bare } = built(t);

  writeFileSync(join(bare, "hooks", "pre-receive"), "#!/bin/sh\necho 'policy: no pushes today' >&2\nexit 1\n", { mode: 0o755 });

  const r = lth(repo, env, "work", "push");

  assert.equal(r.code, 1, JSON.stringify(r.json));
  assert.doesNotMatch(r.json.hint ?? "", /--force/);
});

test("an open pull request lth did not open becomes the task's, and the task moves to in review", (t) => {
  const { env, repo, home, taskLog } = built(t);
  const file = join(home, "pr.md");
  const state = JSON.parse(readFileSync(env.FAKE_GH_STATE!, "utf8"));

  lth(repo, env, "work", "push");
  state.pulls = {
    "owner/repo": [
      {
        number: 55,
        title: "t",
        body: "b",
        head: "feat/6-github-on-the-contract",
        base: "main",
        sha: "f".repeat(40),
        state: "open",
        merged: false,
        draft: false,
        assignees: [],
      },
    ],
  };
  writeFileSync(env.FAKE_GH_STATE!, JSON.stringify(state));
  writeFileSync(file, BODY("6"));

  const r = lth(repo, env, "pr", "create", "--title", "feat(forge): delivery", "--body-file", file);

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.data.created, false);
  assert.equal(r.json.data.task.state, "in_review");
  assert.equal(r.json.data.task.pr, "55");
  assert.match(taskLog(), /pr-adopted/);
});

test("a stacked task whose parent was merged targets the parent's base, with no stacked line", (t) => {
  const { env, repo, home } = inReview(t);
  const state = JSON.parse(readFileSync(env.FAKE_GH_STATE!, "utf8"));

  state.issues["owner/repo#7"] = { ...state.issues["owner/repo#6"], number: 7, title: "Stacked work", comments: [] };
  writeFileSync(env.FAKE_GH_STATE!, JSON.stringify(state));
  lth(repo, env, "work", "start", "7", "--after", "6");
  merge(env.FAKE_GH_STATE!);
  writeFileSync(join(repo, "c.txt"), "c\n");
  git(repo, env, "add", "c.txt");
  git(repo, env, "commit", "-q", "-m", "feat(forge): c");

  lth(repo, env, "judge", "criteria", "7");

  for (const s of ["aligned", "building", "built"]) lth(repo, env, "work", "move", "7", s);

  lth(repo, env, "judge", "7");

  for (const lens of ["code", "security"]) lth(repo, env, "review", "7", "--lens", lens);

  lth(repo, env, "work", "push");

  const file = join(home, "pr7.md");

  writeFileSync(file, BODY("7"));

  const preview = lth(repo, env, "pr", "create", "--title", "feat(forge): stacked", "--body-file", file);

  assert.equal(preview.json.data.base, "main");
  assert.equal(preview.json.data.body, BODY("7") + RISK("a.txt", "c.txt"), "against main, the parent's change shows too");
});

test("a read-only tracker is never asked to close the issue; the task still closes and the user is told", (t) => {
  const { env, repo } = inReview(t);
  const ro = { ...env, STANDIN_READONLY: "1", STANDIN_ID: "6" };

  merge(env.FAKE_GH_STATE!);
  lth(repo, ro, "config", "set", "tracker", "tool:standin");
  lth(repo, ro, "config", "set", "forge", "github");

  const r = lth(repo, ro, "work", "close", "6");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.match(r.json.data.issue, /read-only, close it by hand/);
  assert.equal(r.json.data.task, "done");
});

test("a tracker-only external adapter is never asked as a forge: GitHub answers for the remote", (t) => {
  const { env, repo } = inReview(t);
  const ext = { ...env, STANDIN_CONTRACTS: "tracker", STANDIN_ID: "6" };

  setChecks(env.FAKE_GH_STATE!, [{ name: "test", status: "completed", conclusion: "success" }]);
  lth(repo, ext, "config", "set", "tracker", "tool:standin");

  const r = lth(repo, ext, "pr", "checks", "6");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.data.pr.number, "100");
});

test("the shape check: a reference to another issue does not count, and the title as a whole is at most 100 characters", () => {
  assert.equal(shapeProblems("feat: x", BODY("12"), "Closes #1").length, 1);
  assert.equal(shapeProblems("feat(forge): " + "a".repeat(100), BODY("6"), "Closes #6").length, 1);
  assert.deepEqual(shapeProblems("feat(forge): " + "a".repeat(80), BODY("6"), "Closes #6"), []);
});

test("lth pr checks reads required checks from the pull request's own base, even when it moved", (t) => {
  const { env, repo } = inReview(t);
  const state = JSON.parse(readFileSync(env.FAKE_GH_STATE!, "utf8"));

  state.pulls["owner/repo"][0].base = "release";
  state.protection = { "owner/repo@release": ["e2e"] };
  state.checkRuns = { ["f".repeat(40)]: [{ name: "test", status: "completed", conclusion: "success" }] };
  writeFileSync(env.FAKE_GH_STATE!, JSON.stringify(state));

  const r = lth(repo, env, "pr", "checks");

  assert.equal(r.json.data.state, "missing");
  assert.deepEqual(r.json.data.missing, ["e2e"]);
});

test("a stacked task whose parent merged targets where the forge says the parent went", (t) => {
  const { env, repo, home } = inReview(t);
  const state = JSON.parse(readFileSync(env.FAKE_GH_STATE!, "utf8"));

  state.issues["owner/repo#7"] = { ...state.issues["owner/repo#6"], number: 7, title: "Stacked work", comments: [] };
  writeFileSync(env.FAKE_GH_STATE!, JSON.stringify(state));
  lth(repo, env, "work", "start", "7", "--after", "6");
  merge(env.FAKE_GH_STATE!);

  const merged = JSON.parse(readFileSync(env.FAKE_GH_STATE!, "utf8"));

  // As if the parent's own pull request had been retargeted when its parent merged.
  merged.pulls["owner/repo"][0].base = "trunk";
  writeFileSync(env.FAKE_GH_STATE!, JSON.stringify(merged));
  writeFileSync(join(repo, "c.txt"), "c\n");
  git(repo, env, "add", "c.txt");
  git(repo, env, "commit", "-q", "-m", "feat(forge): c");

  lth(repo, env, "judge", "criteria", "7");

  for (const s of ["aligned", "building", "built"]) lth(repo, env, "work", "move", "7", s);

  lth(repo, env, "judge", "7");

  for (const lens of ["code", "security"]) lth(repo, env, "review", "7", "--lens", lens);

  lth(repo, env, "work", "push");

  const file = join(home, "pr7.md");

  writeFileSync(file, BODY("7"));

  assert.equal(lth(repo, env, "pr", "create", "--title", "feat(forge): stacked", "--body-file", file).json.data.base, "trunk");
});

test("a pull request preview says so loudly when the scanner itself failed", (t) => {
  const { env, repo, home } = built(t);
  const bin = join(home, "bin");
  const file = join(home, "pr.md");

  mkdirSync(bin);
  writeFileSync(join(bin, "gitleaks"), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
  writeFileSync(file, BODY("6"));
  lth(repo, env, "work", "push");

  const r = lth(repo, { ...env, PATH: `${bin}:${env.PATH}` }, "pr", "create", "--title", "feat(forge): delivery", "--body-file", file);

  assert.equal(r.code, 3);
  assert.match(r.json.data.warning, /the scanner failed/);
});

test("a task whose pull request was opened and merged outside lth still closes to done", (t) => {
  const { env, repo } = built(t);
  const state = JSON.parse(readFileSync(env.FAKE_GH_STATE!, "utf8"));

  lth(repo, env, "work", "push");
  state.pulls = {
    "owner/repo": [
      {
        number: 77,
        title: "t",
        body: "b",
        head: "feat/6-github-on-the-contract",
        base: "main",
        sha: "f".repeat(40),
        state: "closed",
        merged: true,
        draft: false,
        assignees: [],
      },
    ],
  };
  writeFileSync(env.FAKE_GH_STATE!, JSON.stringify(state));

  const r = lth(repo, env, "work", "close", "6");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.data.task, "done");
});

test("lth pr checks --wait keeps waiting while no check has started, up to the timeout", (t) => {
  const { env, repo } = inReview(t);
  const started = Date.now();
  const r = lth(repo, { ...env, LTH_POLL_MS: "200" }, "pr", "checks", "--wait", "--timeout", "1");

  assert.equal(r.json.data.state, "none");
  assert.ok(Date.now() - started >= 800, "it waited");
});

test("a task in review whose pull request was closed is told the moves back to built", (t) => {
  const { env, repo, home } = inReview(t);
  const state = JSON.parse(readFileSync(env.FAKE_GH_STATE!, "utf8"));
  const file = join(home, "pr.md");

  state.pulls["owner/repo"][0].state = "closed";
  writeFileSync(env.FAKE_GH_STATE!, JSON.stringify(state));
  writeFileSync(file, BODY("6"));

  const r = lth(repo, env, "pr", "create", "--title", "feat(forge): delivery", "--body-file", file);

  assert.equal(r.code, 3);
  assert.match(r.json.hint ?? "", /lth work move 6 building, then lth work move 6 built/);
});

test("with the repo's own title pattern the title need not be Conventional Commits, but still fits in 100 characters", () => {
  assert.deepEqual(shapeProblems("[CC] Paste images - PD-7", BODY("6"), "Closes #6", undefined, false), []);
  assert.match(shapeProblems(`[CC] ${"a".repeat(100)} - PD-7`, BODY("6"), "Closes #6", undefined, false)[0]!, /over 100 characters/);
});
