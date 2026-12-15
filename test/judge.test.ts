import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { specOf } from "../src/judge.ts";
import { git, isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

const BODY = `## Problem\nCloses #6\n\nThe need.\n\n## Solution\nWhat changed.\n\n## Testing\nnpm test.\n\n## How to revert\nRevert this PR.\n\n## Risk\nTier 1.\n`;

/** A repo on GitHub (the fake) whose pushes go to a local bare repo, with issue 6 holding `criteria`. */
function setup(t: T, criteria = ["It ships.", "It says so."]) {
  const home = tempDir(t);
  const state = { ...ghState(2), visibility: { "owner/repo": "private" } };
  const issue = state.issues["owner/repo#6"];

  issue.user = "jroe";
  issue.labels = ["type/feature", "area/forge"];
  issue.body = `## What\nx\n\n## Criteria\n${criteria.map((c) => `- [ ] ${c}`).join("\n")}\n\n## Check\ny`;
  issue.comments[0]!.body = "## Agreement\n\n- Ship it to everyone.";
  issue.comments[1]!.body = "## Agreement\n\n- Mine, the user's.";

  const s = standIns(t, state);
  const input = join(home, "agent-input.jsonl");
  const env = {
    ...withStandIns(isolatedEnv(home), s),
    FAKE_AGENT_INPUT: input,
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

  const taskDir = join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "tasks", "6");
  const inputs = () =>
    readFileSync(input, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  return { home, env, repo, taskDir, inputs };
}

/** The task started, its criteria checked, a commit with `a.txt`, moved to built and pushed. */
function built(t: T, criteria?: string[]) {
  const ctx = setup(t, criteria);
  const { env, repo, taskDir } = ctx;

  lth(repo, env, "work", "start", "6");
  lth(repo, env, "judge", "criteria", "6");
  writeFileSync(join(repo, "a.txt"), "hello world\n");
  git(repo, env, "add", "a.txt");
  git(repo, env, "commit", "-q", "-m", "feat(forge): a");

  for (const s of ["aligned", "building", "built"]) lth(repo, env, "work", "move", "6", s);

  writeFileSync(
    join(taskDir, "work.md"),
    "# 6\n\n## Evidence\n\nIt ships: node --test passed.\n\n## Decisions\n\nMy own reasoning, which the judge never sees.\n",
  );
  lth(repo, env, "work", "push");

  const body = join(ctx.home, "pr.md");

  writeFileSync(body, BODY);

  const preview = () => lth(repo, env, "pr", "create", "--title", "feat(forge): ship", "--body-file", body);

  return { ...ctx, preview };
}

test("the light pass flags a vague criterion, and the task is not aligned until it is clarified or the user accepts it", (t) => {
  const { env, repo, taskDir } = setup(t, ["It ships.", "It looks nice."]);

  lth(repo, env, "work", "start", "6");

  const unchecked = lth(repo, env, "work", "move", "6", "aligned");

  assert.equal(unchecked.code, 3);
  assert.match(unchecked.json.hint ?? "", /lth judge criteria 6/);

  const check = lth(repo, env, "judge", "criteria", "6");

  assert.equal(check.code, 3);
  assert.deepEqual(
    check.json.data.flagged.map((f: { n: number }) => f.n),
    [2],
  );
  assert.equal(lth(repo, env, "work", "move", "6", "aligned").code, 3);

  const accepted = lth(repo, env, "judge", "criteria", "6", "--accept", "2");

  assert.equal(accepted.code, 0, JSON.stringify(accepted.json));
  assert.equal(lth(repo, env, "work", "move", "6", "aligned").json.data.task.state, "aligned");
  assert.match(readFileSync(join(taskDir, "events.jsonl"), "utf8"), /"event":"criteria-accepted","criteria":\[2\]/);
  assert.equal(lth(repo, env, "judge", "criteria", "6", "--accept", "1").code, 3, "only a flagged criterion can be accepted");
});

test("clear criteria pass the light pass, and the move to aligned goes through", (t) => {
  const { env, repo } = setup(t);

  lth(repo, env, "work", "start", "6");

  const check = lth(repo, env, "judge", "criteria", "6");

  assert.equal(check.code, 0);
  assert.equal(check.json.data.clear, true);
  assert.equal(lth(repo, env, "work", "move", "6", "aligned").json.data.task.state, "aligned");
});

test("the judge gets the criteria, the user's agreement, the diff and the evidence, never the author's reasoning", (t) => {
  const { env, repo, inputs } = built(t);
  const r = lth(repo, env, "judge", "6");

  assert.equal(r.code, 0, JSON.stringify(r.json));

  const given = inputs().find((i) => i.kind === "judge");

  assert.deepEqual(
    given.criteria.map((c: { text: string }) => c.text),
    ["It ships.", "It says so."],
  );
  assert.match(given.agreement, /Mine, the user's/);
  assert.doesNotMatch(given.agreement, /everyone/, "an agreement by someone else is not the user's");
  assert.match(given.diff, /\+hello world/);
  assert.match(given.evidence, /It ships: node --test passed/);
  assert.doesNotMatch(JSON.stringify(given), /My own reasoning/);
  assert.deepEqual(given.tests, ["node --test"]);
});

test("a verdict is sealed with the judged HEAD in the task's folder, and a pull request opens with it", (t) => {
  const { env, repo, taskDir, preview } = built(t);
  const r = lth(repo, env, "judge", "6");
  const verdict = JSON.parse(readFileSync(join(taskDir, "verdict.json"), "utf8"));

  assert.equal(r.code, 0);
  assert.equal(verdict.head, git(repo, env, "rev-parse", "HEAD"));
  assert.deepEqual(
    verdict.criteria.map((c: { verdict: string }) => c.verdict),
    ["met", "met"],
  );
  assert.deepEqual(verdict.criteria[0].quote, { command: "node --test", output: "pass 3" });
  assert.equal(preview().code, 3, "the preview");
  assert.ok(preview().json.data.hash);
});

test("a planted unmet criterion stops the pull request", (t) => {
  const { env, repo, preview } = built(t);
  const r = lth(repo, { ...env, FAKE_JUDGE_VERDICT: "not met" }, "judge", "6");

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /#1 are not met \(round 1 of 3\)/);

  const refused = preview();

  assert.equal(refused.code, 3);
  assert.match(refused.json.error ?? "", /the judge does not allow it yet: criteria #1 are not met/);
  assert.equal(refused.json.data, undefined, "no preview");
});

test("an invented quote is dropped and the criterion becomes unverifiable; a real one is kept", (t) => {
  const { env, repo } = built(t);
  const quote = (q: unknown) => lth(repo, { ...env, FAKE_JUDGE_QUOTE: JSON.stringify(q) }, "judge", "6").json.data.criteria[0];

  const invented = quote({ path: "a.txt", line: 1, text: "goodbye" });

  assert.equal(invented.verdict, "unverifiable");
  assert.match(invented.dropped, /a\.txt:1 does not hold that text/);

  const real = quote({ path: "a.txt", line: 1, text: "hello world" });

  assert.equal(real.verdict, "met");
  assert.equal(real.dropped, undefined);
});

test("a quote of a command the judge did not run, or of output it did not print, is dropped", (t) => {
  const { env, repo, taskDir } = built(t);

  lth(repo, { ...env, FAKE_JUDGE_QUOTE: JSON.stringify({ command: "npm run lint", output: "pass 3" }) }, "judge", "6");

  assert.match(JSON.parse(readFileSync(join(taskDir, "verdict.json"), "utf8")).criteria[0].dropped, /did not run npm run lint/);

  lth(repo, { ...env, FAKE_JUDGE_QUOTE: JSON.stringify({ command: "node --test", output: "pass 99" }) }, "judge", "6");

  assert.match(JSON.parse(readFileSync(join(taskDir, "verdict.json"), "utf8")).criteria[0].dropped, /did not print that/);
});

test("a criterion left unverifiable goes to the user: the preview shows it and its OK answers it", (t) => {
  const { env, repo, preview } = built(t);

  lth(repo, { ...env, FAKE_JUDGE_VERDICT: "unverifiable" }, "judge", "6");

  const r = preview();

  assert.equal(r.code, 3);
  assert.deepEqual(
    r.json.data.unverifiable.map((c: { n: number }) => c.n),
    [1],
  );
  assert.match(r.json.error ?? "", /could not verify/);

  const opened = lth(
    repo,
    env,
    "pr",
    "create",
    "--title",
    "feat(forge): ship",
    "--body-file",
    join(repo, "..", "nothing"),
    "--approve",
    r.json.data.hash,
  );

  assert.notEqual(opened.json.data?.created, true, "a different body is not approved");
});

test("a commit after the verdict makes it stale, and the pull request is refused until it is judged again", (t) => {
  const { env, repo, preview } = built(t);

  lth(repo, env, "judge", "6");
  writeFileSync(join(repo, "b.txt"), "b\n");
  git(repo, env, "add", "b.txt");
  git(repo, env, "commit", "-q", "-m", "feat(forge): b");
  lth(repo, env, "work", "push");

  const stale = preview();

  assert.equal(stale.code, 3);
  assert.match(stale.json.error ?? "", /the verdict judged [0-9a-f]{7}, not this commit/);
  assert.match(stale.json.hint ?? "", /lth judge 6/);

  lth(repo, env, "judge", "6");

  assert.ok(preview().json.data.hash);
});

test("a judge that did not run the tests cannot call anything met: those criteria go to the user", (t) => {
  const { env, repo, taskDir } = built(t);
  const quote = JSON.stringify({ path: "a.txt", line: 1, text: "hello world" });
  const r = lth(repo, { ...env, FAKE_JUDGE_SKIP_TESTS: "1", FAKE_JUDGE_QUOTE: quote }, "judge", "6");
  const verdict = JSON.parse(readFileSync(join(taskDir, "verdict.json"), "utf8"));

  assert.equal(r.code, 3);
  assert.deepEqual(verdict.ran, []);
  assert.equal(verdict.criteria[0].verdict, "unverifiable");
  assert.equal(verdict.criteria[0].dropped, "the judge did not run the tests");

  // A test command the permissions stopped did not run either.
  lth(repo, { ...env, FAKE_JUDGE_REFUSED: "1", FAKE_JUDGE_QUOTE: quote }, "judge", "6");

  const refused = JSON.parse(readFileSync(join(taskDir, "verdict.json"), "utf8"));

  assert.equal(refused.ran[0].refused, true);
  assert.equal(refused.criteria[0].dropped, "the judge did not run the tests");
  assert.match(refused.criteria[1].dropped, /did not run node --test/, "a refusal is not output to quote");

  lth(repo, env, "judge", "6");

  assert.deepEqual(JSON.parse(readFileSync(join(taskDir, "verdict.json"), "utf8")).ran, [
    { command: "node --test", tail: "ℹ pass 3\nℹ fail 0" },
  ]);
});

test("a pull request without any verdict is refused", (t) => {
  const { preview } = built(t);
  const r = preview();

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /no verdict from the judge/);
});

test("after three rounds with a criterion not met, the task is blocked and handed to the user", (t) => {
  const { env, repo, taskDir } = built(t);
  const notMet = { ...env, FAKE_JUDGE_VERDICT: "not met" };

  assert.match(lth(repo, notMet, "judge", "6").json.error ?? "", /round 1 of 3/);
  assert.match(lth(repo, notMet, "judge", "6").json.error ?? "", /round 2 of 3/);

  const third = lth(repo, notMet, "judge", "6");

  assert.equal(third.code, 3);
  assert.match(third.json.error ?? "", /after 3 rounds[^]*blocked and goes to the user/);
  assert.equal(JSON.parse(readFileSync(join(taskDir, "state.json"), "utf8")).state, "blocked");
  assert.match(lth(repo, env, "judge", "6").json.error ?? "", /the task is blocked/);

  // The user unblocks it: three rounds again.
  assert.match(third.json.hint ?? "", /lth work move 6 delivering/, "back to where it was: pushed, so delivering");
  assert.equal(lth(repo, env, "work", "move", "6", "delivering").code, 0);

  const again = lth(repo, env, "judge", "6");

  assert.equal(again.code, 0, JSON.stringify(again.json));
});

test("a round counts only while a criterion is not met: a passing verdict starts the count again", (t) => {
  const { env, repo } = built(t);
  const notMet = { ...env, FAKE_JUDGE_VERDICT: "not met" };

  for (let i = 0; i < 4; i++) assert.equal(lth(repo, env, "judge", "6").code, 0, `passing round ${i + 1}`);

  assert.match(lth(repo, notMet, "judge", "6").json.error ?? "", /round 1 of 3/);
  assert.match(lth(repo, notMet, "judge", "6").json.error ?? "", /round 2 of 3/);
  assert.equal(lth(repo, env, "judge", "6").code, 0);
  assert.match(lth(repo, notMet, "judge", "6").json.error ?? "", /round 1 of 3/);
});

test("a judge that changes a tracked file or commits has its verdict thrown away", (t) => {
  const { env, repo, taskDir } = built(t);

  for (const what of ["file", "commit"]) {
    const r = lth(repo, { ...env, FAKE_JUDGE_WRITES: what }, "judge", "6");

    assert.equal(r.code, 3, what);
    assert.match(r.json.error ?? "", what === "file" ? /changed the checkout \(files: a\.txt\)/ : /changed the checkout \(HEAD moved/);
    assert.ok(!existsSync(join(taskDir, "verdict.json")), what);

    git(repo, env, "reset", "-q", "--hard", "HEAD@{1}");
  }
});

test("Claude's judge runs its commands in the sandbox without asking, since permission rules may be ignored", () => {
  const args = claude.judgeCommand({ system: "S", tests: ["npm test"] });
  const settings = JSON.parse(args.find((a) => a.startsWith("--settings="))!.slice(11));

  assert.deepEqual(settings.sandbox, { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false });
});

test("a judge that writes and then fails, or leaves a new file, is caught too", (t) => {
  const { env, repo, taskDir } = built(t);
  const failed = lth(repo, { ...env, FAKE_JUDGE_WRITES: "then-fail" }, "judge", "6");

  assert.match(failed.json.error ?? "", /changed the checkout \(files: a\.txt\)/);

  git(repo, env, "checkout", "-q", "a.txt");

  const planted = lth(repo, { ...env, FAKE_JUDGE_WRITES: "untracked" }, "judge", "6");

  assert.match(planted.json.error ?? "", /changed the checkout \(files: planted\.txt\)/);
  assert.ok(!existsSync(join(taskDir, "verdict.json")));
});

test("a quote at a line below 1 is dropped", (t) => {
  const { env, repo } = built(t);
  const r = lth(repo, { ...env, FAKE_JUDGE_QUOTE: JSON.stringify({ path: "a.txt", line: -5, text: "hello world" }) }, "judge", "6");

  assert.equal(r.json.data.criteria[0].dropped, "line -5 is not a line");
});

test("criteria changed in the issue after the light pass or the verdict stop the judge and the pull request", (t) => {
  const { env, repo, preview, home } = built(t);

  lth(repo, env, "judge", "6");

  const stateFile = join(env.FAKE_GH_STATE!);
  const state = JSON.parse(readFileSync(stateFile, "utf8"));

  state.issues["owner/repo#6"].body = state.issues["owner/repo#6"].body.replace("It says so.", "It says so, loudly.");
  writeFileSync(stateFile, JSON.stringify(state));

  assert.match(preview().json.error ?? "", /criteria or agreement changed since the verdict/);
  assert.match(lth(repo, env, "judge", "6").json.error ?? "", /changed since the light pass/);

  lth(repo, env, "judge", "criteria", "6");

  assert.equal(lth(repo, env, "judge", "6").code, 0);
  assert.ok(preview().json.data.hash);
  assert.ok(home);
});

test("an issue someone else wrote is judged only on the criteria the user restated", (t) => {
  const { env, repo } = setup(t);
  const stateFile = env.FAKE_GH_STATE!;
  const state = JSON.parse(readFileSync(stateFile, "utf8"));

  state.issues["owner/repo#6"].user = "someone-else";
  writeFileSync(stateFile, JSON.stringify(state));
  lth(repo, env, "work", "start", "6");

  const r = lth(repo, env, "judge", "criteria", "6");

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /written by someone else/);
});

test("ignored files a test run leaves are listed, not a change; new content in an ignored file that was there is", (t) => {
  const { env, repo, taskDir } = built(t);

  writeFileSync(join(repo, ".git", "info", "exclude"), ".cache/\n.envrc\n");
  writeFileSync(join(repo, ".envrc"), "export A=1\n");

  const cached = lth(repo, { ...env, FAKE_JUDGE_WRITES: "cache" }, "judge", "6");

  assert.equal(cached.code, 0, JSON.stringify(cached.json));
  assert.deepEqual(JSON.parse(readFileSync(join(taskDir, "verdict.json"), "utf8")).newIgnored, [".cache/"]);

  const planted = lth(repo, { ...env, FAKE_JUDGE_WRITES: "envrc" }, "judge", "6");

  assert.match(planted.json.error ?? "", /changed the checkout \(files: \.envrc\)/);
});

test("a judge that keeps changing the checkout reaches the user after three rounds", (t) => {
  const { env, repo, taskDir } = built(t);
  const writes = { ...env, FAKE_JUDGE_WRITES: "untracked" };

  for (const round of [1, 2]) {
    assert.match(lth(repo, writes, "judge", "6").json.error ?? "", new RegExp(`round ${round} of 3`));
    rmSync(join(repo, "planted.txt"));
  }

  assert.match(lth(repo, writes, "judge", "6").json.error ?? "", /round 3: its verdict is thrown away, and the task is blocked/);
  assert.equal(JSON.parse(readFileSync(join(taskDir, "state.json"), "utf8")).state, "blocked");
});

test("with no test command configured, the judge does not run", (t) => {
  const { env, repo } = built(t);

  lth(repo, env, "config", "set", "commands.test", "");

  const r = lth(repo, env, "judge", "6");

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /no test command/);
});

test("a quote that names the file by its absolute path inside the checkout is the same file", (t) => {
  const { env, repo } = built(t);
  const quote = JSON.stringify({ path: join(repo, "a.txt"), line: 1, text: "hello world" });
  const kept = lth(repo, { ...env, FAKE_JUDGE_QUOTE: quote }, "judge", "6").json.data.criteria[0];

  assert.equal(kept.verdict, "met");

  const outside = JSON.stringify({ path: "/etc/hostname", line: 1, text: "x" });

  assert.match(lth(repo, { ...env, FAKE_JUDGE_QUOTE: outside }, "judge", "6").json.data.criteria[0].dropped, /outside the repo/);
});

test("a criterion added after a clean light pass keeps the task from aligned, and an accept against an old pass is refused", (t) => {
  const { env, repo } = setup(t, ["It ships.", "It looks nice."]);
  const stateFile = env.FAKE_GH_STATE!;

  const edit = (from: string, to: string) => {
    const state = JSON.parse(readFileSync(stateFile, "utf8"));

    state.issues["owner/repo#6"].body = state.issues["owner/repo#6"].body.replace(from, to);
    writeFileSync(stateFile, JSON.stringify(state));
  };

  lth(repo, env, "work", "start", "6");
  lth(repo, env, "judge", "criteria", "6");
  edit("- [ ] It looks nice.", "- [ ] It looks nice.\n- [ ] It is fast.");

  assert.match(lth(repo, env, "judge", "criteria", "6", "--accept", "2").json.error ?? "", /changed since the light pass/);
  assert.match(lth(repo, env, "work", "move", "6", "aligned").json.error ?? "", /changed since the light pass/);

  // Run again: the user's accept of #2 stands only once given against this pass.
  lth(repo, env, "judge", "criteria", "6");
  lth(repo, env, "judge", "criteria", "6", "--accept", "2,3");

  assert.equal(lth(repo, env, "work", "move", "6", "aligned").code, 0);
});

test("a light pass run again keeps the user's accepts for criteria that did not change, and the judge heeds what it flags", (t) => {
  const { env, repo } = setup(t, ["It ships.", "It looks nice."]);
  const stateFile = env.FAKE_GH_STATE!;

  lth(repo, env, "work", "start", "6");
  writeFileSync(join(repo, "a.txt"), "hello world\n");
  git(repo, env, "add", "a.txt");
  git(repo, env, "commit", "-q", "-m", "feat(forge): a");
  // Criterion 2 is flagged, and the user accepts it.
  lth(repo, env, "judge", "criteria", "6");
  lth(repo, env, "judge", "criteria", "6", "--accept", "2");

  for (const s of ["aligned", "building", "built"]) lth(repo, env, "work", "move", "6", s);

  const again = lth(repo, env, "judge", "criteria", "6");

  assert.deepEqual(again.json.data.accepted, [2]);

  const state = JSON.parse(readFileSync(stateFile, "utf8"));

  state.issues["owner/repo#6"].body = state.issues["owner/repo#6"].body.replace("It ships.", "It ships properly.");
  writeFileSync(stateFile, JSON.stringify(state));
  lth(repo, env, "judge", "criteria", "6");

  assert.match(lth(repo, env, "judge", "6").json.error ?? "", /the light pass found criteria #1 vague/);
});

test("an agreement changed after the verdict stops the pull request", (t) => {
  const { env, repo, preview } = built(t);

  lth(repo, env, "judge", "6");

  const stateFile = env.FAKE_GH_STATE!;
  const state = JSON.parse(readFileSync(stateFile, "utf8"));

  state.issues["owner/repo#6"].comments.push({
    id: 99,
    user: "jroe",
    body: "## Changes to the agreement\n\n- Only to some.",
    created_at: "2026-12-15T00:00:00Z",
  });
  writeFileSync(stateFile, JSON.stringify(state));

  assert.match(preview().json.error ?? "", /criteria or agreement changed since the verdict/);
});

test("run from a subdirectory, the judge still sees its writes and keeps a quote by absolute path", (t) => {
  const { env, repo } = built(t);
  const sub = join(repo, "docs");

  mkdirSync(sub);
  writeFileSync(join(repo, "notes.txt"), "mine\n");

  const quote = JSON.stringify({ path: join(repo, "a.txt"), line: 1, text: "hello world" });

  assert.equal(lth(sub, { ...env, FAKE_JUDGE_QUOTE: quote }, "judge", "6").json.data.criteria[0].verdict, "met");

  // An untracked file that was there, rewritten by the judge from wherever it runs.
  const r = lth(sub, { ...env, FAKE_JUDGE_WRITES: "untracked" }, "judge", "6");

  assert.match(r.json.error ?? "", /changed the checkout \(files: planted\.txt\)/);
});

test("writes inside an untracked repository of its own are seen", (t) => {
  const { env, repo } = built(t);
  const lib = join(repo, "vendor", "lib");

  mkdirSync(lib, { recursive: true });
  git(lib, env, "init", "-q");
  writeFileSync(join(lib, "run.sh"), "echo ok\n");

  const r = lth(repo, { ...env, FAKE_JUDGE_WRITES: "nested" }, "judge", "6");

  assert.match(r.json.error ?? "", /changed the checkout \(files: vendor\/lib\/\)/);
});

test("git config the judge sets does not make lth's own git status run a command", (t) => {
  const { env, repo, home } = built(t);
  const mark = join(home, "fsmonitor-ran");
  const script = join(home, "fsmonitor.sh");

  writeFileSync(script, `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 });
  lth(repo, { ...env, FAKE_JUDGE_WRITES: "fsmonitor", FAKE_JUDGE_MARK_SCRIPT: script }, "judge", "6");

  assert.ok(!existsSync(mark), "lth ran the fsmonitor command");
});

test("the judge refuses uncommitted changes and a branch that is not checked out", (t) => {
  const { env, repo } = built(t);

  writeFileSync(join(repo, "a.txt"), "changed\n");

  assert.match(lth(repo, env, "judge", "6").json.error ?? "", /uncommitted changes/);

  git(repo, env, "checkout", "-q", "a.txt");
  git(repo, env, "switch", "-q", "main");

  assert.match(lth(repo, env, "judge", "6").json.error ?? "", /is not checked out here/);
});

test("a judge that fails leaves no verdict and says so", (t) => {
  const { env, repo, taskDir } = built(t);
  const r = lth(repo, { ...env, FAKE_AGENT: "fail" }, "judge", "6");

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /the judge could not run/);
  assert.ok(!existsSync(join(taskDir, "verdict.json")));
});

test("the agreement is only the user's own comments headed so", () => {
  const issue = {
    id: "6",
    title: "t",
    url: "u",
    state: "open" as const,
    author: "jroe",
    labels: [],
    body: "## Criteria\n- [ ] A.\n- [x] B.",
    comments: [
      { id: "1", author: "other", body: "## Agreement\nTheirs.", createdAt: "" },
      { id: "2", author: "JRoe", body: "## Agreement\nMine.", createdAt: "" },
      { id: "3", author: "jroe", body: "Just a note.", createdAt: "" },
      { id: "4", author: "jroe", body: "## Changes to the agreement\nMore.", createdAt: "" },
    ],
  };

  assert.deepEqual(specOf(issue, "jroe"), {
    criteria: ["A.", "B."],
    agreement: "## Agreement\nMine.\n\n## Changes to the agreement\nMore.",
    byOthers: false,
  });

  // Someone else's issue: its criteria only as the user restated them in their own agreement.
  const theirs = { ...issue, author: "other" };

  assert.deepEqual(specOf(theirs, "jroe").criteria, []);

  const restated = {
    ...theirs,
    comments: [
      ...theirs.comments,
      { id: "5", author: "jroe", body: "## Agreement\nOk.\n\n## Criteria\n- [ ] A, as I see it.", createdAt: "" },
    ],
  };

  assert.deepEqual(specOf(restated, "jroe").criteria, ["A, as I see it."]);
});

test("Claude's judge may read and run only the test commands, in its sandbox, and its run is read back", () => {
  const args = claude.judgeCommand({ system: "S", tests: ["npm test", "node --test"], model: "other" });

  assert.ok(args.includes("--tools=Read,Grep,Glob,Bash"));
  assert.ok(!args.includes("--safe-mode"), "safe mode would turn lathe's read hook off");
  assert.ok(args.includes("--setting-sources="), "no user, project or local settings");

  const given = JSON.parse(args.find((a) => a.startsWith("--settings="))!.slice(11));

  assert.match(given.hooks.PreToolUse[0].hooks[0].command, /bin\/lth\.js['"]? hook pre-tool$/);
  assert.equal(given.hooks.PreToolUse[0].hooks[0].onFailure, "block");
  assert.match(given.hooks.PreToolUse[0].matcher, /Read/);

  const rules = args.indexOf("--allowedTools");

  assert.deepEqual(
    args.slice(rules + 1, rules + 6),
    ["Read", "Grep", "Glob", "Bash(npm test:*)", "Bash(node --test:*)"],
    "one argument per rule",
  );
  assert.match(args[rules + 6]!, /^--/);
  assert.ok(args.some((a) => a.startsWith("--settings=") && JSON.parse(a.slice(11)).sandbox.allowUnsandboxedCommands === false));
  assert.ok(args.includes("--model=other"));
  assert.ok(!args.some((a) => a.startsWith("--tools=") && /Write|Edit/.test(a)), "no tool that writes");
  assert.ok(claude.judgeCommand({ system: "S", tests: [] }).includes("--tools=Read,Grep,Glob"));

  const stream = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "npm test" } }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "b", name: "Read", input: { file_path: "x" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "ok 1" }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b", content: "file text" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "c", name: "Bash", input: { command: "npm test" } }] } },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "c", is_error: true, content: "This command requires approval" }] },
    },
    // A failing run whose own output says "denied" ran: only Claude Code's refusal means it did not.
    { type: "assistant", message: { content: [{ type: "tool_use", id: "d", name: "Bash", input: { command: "npm test" } }] } },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "d", is_error: true, content: "✖ a read of .env is denied\nℹ fail 1" }] },
    },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "e", name: "Bash", input: { command: "npm test | tail" } }] } },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "e",
            is_error: true,
            content: "Claude requested permissions to use Bash, but you haven't granted it yet.",
          },
        ],
      },
    },
    { type: "result", result: '{"criteria":[]}' },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");

  assert.deepEqual(claude.judgeRun(stream + "\nnot json"), {
    answer: '{"criteria":[]}',
    commands: [
      { command: "npm test", output: "ok 1" },
      { command: "npm test", output: "This command requires approval", refused: true },
      { command: "npm test", output: "✖ a read of .env is denied\nℹ fail 1" },
      { command: "npm test | tail", output: "Claude requested permissions to use Bash, but you haven't granted it yet.", refused: true },
    ],
  });
});

test("the grill skill runs the light pass before it marks a task as aligned, and leaves accepting to the user", () => {
  const grill = readFileSync(join(import.meta.dirname, "..", "skills", "grill", "SKILL.md"), "utf8");
  const pass = grill.indexOf("`lth judge criteria <id>`");

  assert.ok(pass > 0 && pass < grill.indexOf("`lth work move <id> aligned`"));
  assert.match(grill, /Only the user may accept a criterion[^]*--accept <n>/);
});
