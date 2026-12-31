import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { closeTask } from "../src/deliver-close.ts";
import { createPr } from "../src/deliver-pr.ts";
import { prChecks } from "../src/deliver-ci.ts";
import { pushTask } from "../src/deliver-push.ts";
import { pullRequestOf, refuseInTaskSession, reportTask, taskSessionOf } from "../src/sessions.ts";
import { startTask } from "../src/work.ts";
import { ask, call, cycle, prBody } from "./harness.ts";
import { git, lth, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

/** Task 6 started in its own worktree, built there, judged and reviewed clean on its HEAD. */
function inWorktree(t: T) {
  const c = cycle(t);

  assert.equal(call(() => startTask(c.mem.hub, "6", c.repo, undefined, true)).code, 0);

  const wt: string = c.state().worktree;

  const commit = (file: string) => {
    writeFileSync(join(wt, file), `${file}\n`);
    git(wt, c.env, "add", file);
    git(wt, c.env, "commit", "-q", "-m", `feat(forge): ${file}`);
  };

  c.criteria();
  commit("a.txt");
  c.move("6", "aligned", "building", "built");
  writeFileSync(
    join(c.dir(), "work.md"),
    "# 6\n\n## Criteria\n\n- [x] It works.\n\n## Evidence\n\nnode --test passed.\n\n## Decisions\n\nnone\n\n## Summary\n\nIt ships, and says so.\n\n## Pull request\n\nfeat(forge): ship it\n\n## Problem\nCloses #6\n",
  );
  assert.equal(c.judge({}, "6", wt).code, 0);
  assert.equal(c.review("code", [], {}, {}, "6", wt).code, 0);
  assert.equal(c.review("security", [], {}, {}, "6", wt).code, 0);

  const report = () => call(() => reportTask(wt));
  const push = () => call(() => pushTask(c.repo, c.home, false, "6"));

  const pr = (approve?: string) => {
    const file = join(c.home, "pr.md");

    writeFileSync(file, prBody());

    return call(() =>
      createPr(
        c.mem.hub,
        c.mem.hub,
        { title: "feat(forge): ship", file, draft: false, approve, attribution: claude.attribution, issue: "6" },
        c.repo,
        c.home,
        ask,
      ),
    );
  };

  return { ...c, wt, commit, report, push, pr };
}

test("publishing refuses inside a task's worktree, its folders included, and not in the main checkout", (t) => {
  const c = inWorktree(t);

  assert.equal(taskSessionOf(c.wt), "6");
  assert.equal(taskSessionOf(realpathSync(c.repo)), undefined);
  assert.doesNotThrow(() => refuseInTaskSession(c.repo, "lth work push"));

  for (const where of [c.wt, join(c.wt, ".")]) {
    assert.throws(
      () => refuseInTaskSession(where, "lth comment"),
      (e: unknown) => e instanceof Error && /orchestrating session/.test(e.message) && (e as { code?: number }).code === 3,
    );
  }
});

test("each publishing command refuses from a task's worktree, saying to run it from the orchestrating session", (t) => {
  const c = inWorktree(t);
  const body = join(c.home, "body.md");

  writeFileSync(body, "Text.\n");

  for (const args of [
    ["work", "push"],
    ["work", "close", "6"],
    ["pr", "create", "--title", "feat(x): y", "--body-file", body],
    ["pr", "edit", "6", "--title", "feat(x): y"],
    // Without --approve, these two leave the publication pending for the orchestrating session (#119).
    ["comment", "6", "--body-file", body, "--approve", "0".repeat(64)],
    ["issue", "create", "--title", "x", "--body-file", body, "--approve", "0".repeat(64)],
    ["work", "publish", "6", "1", "--approve", "0".repeat(64)],
    ["issue", "edit", "6", "--title", "x"],
    ["issue", "label", "6", "--add", "x"],
    ["issue", "assign", "6", "--add", "me"],
    // The wiki steers every later agent: only the orchestrating session writes it, after the user's OK.
    ["vault", "wiki", "forge", "--body-file", body, "--summary", "x", "--source", "y", "--approve", "0".repeat(64)],
    ["vault", "source", "x", "--body-file", body],
    // It changes the settings every task is gated by.
    ["setup", "upgrade"],
  ]) {
    const r = lth(c.wt, c.env, ...args);

    assert.equal(r.code, 3, args.join(" "));
    assert.match(r.json.error!, /orchestrating session/, args.join(" "));
  }
});

test("from the main checkout, push, pull request, checks and close work on a task in its worktree, with a fresh report", (t) => {
  const c = inWorktree(t);

  assert.equal(c.push().code, 3, "no report yet");
  assert.match(c.push().error!, /no report/);

  const reported = c.report();

  assert.equal(reported.code, 0);
  assert.equal(reported.data.head, git(c.wt, c.env, "rev-parse", "HEAD"));
  assert.equal(c.sealed("report.json").criteria[0].met, true);
  assert.deepEqual(
    c.sealed("report.json").review.map((r: { lens: string }) => r.lens),
    ["code", "security"],
  );

  assert.equal(c.push().code, 0);

  const preview = c.pr();

  assert.equal(preview.code, 3);
  assert.ok(preview.data.hash);

  const opened = c.pr(preview.data.hash);

  assert.equal(opened.code, 0);
  c.mem.pulls[0]!.headSha = git(c.wt, c.env, "rev-parse", "HEAD");
  c.mem.checks[c.mem.pulls[0]!.headSha] = [{ name: "test", state: "success" }];
  assert.equal(call(() => prChecks(c.mem.hub, c.repo, { issue: "6", wait: false, timeout: 10, missingAfter: 600, rerun: false })).code, 0);

  c.mem.pulls[0]!.state = "merged";
  assert.equal(call(() => closeTask(c.mem.hub, c.mem.hub, "6", {}, c.repo, c.home, ask)).code, 0);
});

test("a task session cannot change lathe's config, which steers every gate: risk.tier2 picks the lenses (S3-1)", (t) => {
  const c = inWorktree(t);

  for (const args of [
    ["config", "set", "risk.tier2", ""],
    ["config", "--user", "set", "vault", "/v"],
  ]) {
    const r = lth(c.wt, c.env, ...args);

    assert.equal(r.code, 3, args.join(" "));
    assert.match(r.json.error!, /session of task 6/, args.join(" "));
  }

  assert.equal(lth(c.wt, c.env, "config", "get", "risk.tier2").json.data.value, "**", "unchanged, and still readable");
  assert.equal(lth(c.repo, c.env, "config", "set", "risk.tier2", "src/**").code, 0, "the main checkout sets it");
  // Outside any repo there is no task session: the user's own config is set as before (C6-1).
  assert.equal(lth(tempDir(t), c.env, "config", "--user", "set", "vault", "/v").code, 0, "outside a repo");
});

test("a report the branch moved past is refused, and one written before the judge or the review is too", (t) => {
  const c = inWorktree(t);

  assert.equal(c.report().code, 0);
  c.commit("b.txt");

  const stale = c.push();

  assert.equal(stale.code, 3);
  assert.match(stale.error!, /report of task 6 is for/);
  assert.match(stale.hint!, /lth work report 6/);

  const again = c.report();

  // Both lenses first, then the judge: the report asks for them in that order.
  assert.equal(again.code, 3, "the review has not seen the new commit");
  assert.match(again.hint!, /lth review 6 --lens code/);
});

test("from the main checkout, the hints name the task, so the next command runs as written", (t) => {
  const c = inWorktree(t);

  c.report();
  c.push();

  const preview = c.pr();

  assert.match(
    call(() => prChecks(c.mem.hub, c.repo, { issue: "6", wait: false, timeout: 10, missingAfter: 600, rerun: false })).hint!,
    /lth pr create '?6'?/,
    "no pull request yet",
  );
  assert.match(preview.hint!, /lth pr create '?6'? --title/);
});

test("the report is checked against the branch that is pushed, not what the worktree has checked out", (t) => {
  const c = inWorktree(t);

  c.report();
  c.commit("b.txt");
  git(c.wt, c.env, "checkout", "-q", "--detach", "HEAD~1");

  const r = c.push();

  assert.equal(r.code, 3);
  assert.match(r.error!, /detached HEAD/);

  // A fresh report, then the worktree off its branch: the pull request would read the wrong HEAD.
  git(c.wt, c.env, "checkout", "-q", c.state().branch);
  c.judge({}, "6", c.wt);
  c.review("code", [], {}, {}, "6", c.wt);
  c.review("security", [], {}, {}, "6", c.wt);
  assert.equal(c.report().code, 0);
  assert.equal(c.push().code, 0);
  git(c.wt, c.env, "checkout", "-q", "--detach");

  const pr = c.pr();

  assert.equal(pr.code, 3);
  assert.match(pr.error!, /worktree of task 6 is on a detached HEAD/);
});

test("a task whose worktree is gone is refused from the main checkout, saying so", (t) => {
  const c = inWorktree(t);

  c.report();
  rmSync(c.wt, { recursive: true, force: true });

  const r = c.push();

  assert.equal(r.code, 3);
  assert.match(r.error!, /worktree of task 6 is gone/);
});

test("a task without a worktree, named from a checkout on another branch, is refused instead of measured from it", (t) => {
  const c = cycle(t);

  c.built();
  c.judge();
  c.review("code");
  c.review("security");
  git(c.repo, c.env, "checkout", "-q", "main");

  const r = call(() => pushTask(c.repo, c.home, false, "6"));

  assert.equal(r.code, 3);
  assert.match(r.error!, /this checkout is on main/);
});

test("a task pushed once, its branch rebased in its session, reports again from delivering", (t) => {
  const c = inWorktree(t);

  c.report();
  assert.equal(c.push().code, 0);
  assert.equal(c.state().state, "delivering");
  c.commit("b.txt");
  c.judge({}, "6", c.wt);
  c.review("code", [], {}, {}, "6", c.wt);
  c.review("security", [], {}, {}, "6", c.wt);

  assert.equal(c.report().code, 0);
});

test("a report carries what was done and the pull request's draft, and is refused without them", (t) => {
  const c = inWorktree(t);
  const work = join(c.dir(), "work.md");
  const full = readFileSync(work, "utf8");

  writeFileSync(work, full.replace(/## Summary[\s\S]*$/, ""));

  const missing = c.report();

  assert.equal(missing.code, 3);
  assert.match(missing.error!, /## Summary/);
  assert.match(missing.error!, /## Pull request/);

  writeFileSync(work, full);
  assert.equal(c.report().code, 0);
  assert.equal(c.sealed("report.json").summary, "It ships, and says so.");
  assert.match(c.sealed("report.json").pullRequest, /^feat\(forge\): ship it\n\n## Problem\nCloses #6/);
});

test("lth work report <issue> from the main checkout reads the task's report, without sealing it again", (t) => {
  const c = inWorktree(t);

  assert.equal(call(() => reportTask(c.repo, "6")).code, 3, "no report yet");
  c.report();

  const events = () =>
    readFileSync(join(c.dir(), "events.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.includes('"reported"')).length;
  const before = events();
  const read = call(() => reportTask(c.repo, "6"));

  assert.equal(read.code, 0, JSON.stringify(read));
  assert.equal(read.data.report.summary, "It ships, and says so.");
  assert.equal(read.data.report.head, git(c.wt, c.env, "rev-parse", "HEAD"));
  assert.equal(events(), before);

  // The branch moved past it: read, and said to be stale, as delivering from it is refused.
  c.commit("b.txt");

  const stale = call(() => reportTask(c.repo, "6"));

  assert.equal(stale.code, 3);
  assert.match(stale.error!, /report of task 6 is for/);
  assert.equal(stale.data.report.summary, "It ships, and says so.");
});

test("the pull request's draft keeps its own headings and ends at the work file's next section", () => {
  const work = "## Pull request\n\nfeat(x): y\n\n## Problem\nCloses #6\n\n## Testing\nnpm test\n\n## Next\n\ndeliver it\n";

  assert.equal(pullRequestOf(work), "feat(x): y\n\n## Problem\nCloses #6\n\n## Testing\nnpm test");
  assert.equal(pullRequestOf("## Summary\n\nx\n"), "");
  assert.equal(
    pullRequestOf("## Decisions\n\n```markdown\n## Pull request\nquoted\n```\n\n## Pull request\n\nfeat(x): z\n"),
    "feat(x): z",
    "a quoted heading is not the draft",
  );
});

test("a report after a commit touching only tests takes the earlier verdict, once a green run is recorded on it (#177)", (t) => {
  const c = inWorktree(t);

  c.commit("a.test.ts");
  assert.equal(c.review("code", [], {}, {}, "6", c.wt).code, 0);
  assert.equal(c.review("security", [], {}, {}, "6", c.wt).code, 0);

  const without = c.report();

  assert.equal(without.code, 3);
  assert.match(without.hint!, /lth test 6/);

  const head = git(c.wt, c.env, "rev-parse", "HEAD").trim();

  writeFileSync(join(c.dir(), "test-run.json"), JSON.stringify({ head, command: "node --test", exit: 0, summary: "", at: "" }));
  assert.equal(c.report().code, 0);
});
