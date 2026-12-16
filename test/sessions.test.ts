import { test } from "node:test";
import assert from "node:assert/strict";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { closeTask, createPr, prChecks, pushTask } from "../src/deliver.ts";
import { refuseInTaskSession, reportTask, taskSessionOf } from "../src/sessions.ts";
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
    "# 6\n\n## Criteria\n\n- [x] It works.\n\n## Evidence\n\nnode --test passed.\n\n## Decisions\n\nnone\n",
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
    ["comment", "6", "--body-file", body],
    ["issue", "create", "--title", "x", "--body-file", body],
    ["issue", "edit", "6", "--title", "x"],
    ["issue", "label", "6", "--add", "x"],
    ["issue", "assign", "6", "--add", "me"],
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
  assert.equal(call(() => prChecks(c.mem.hub, c.repo, { issue: "6", wait: false, timeout: 10 })).code, 0);

  c.mem.pulls[0]!.state = "merged";
  assert.equal(call(() => closeTask(c.mem.hub, c.mem.hub, "6", {}, c.repo, c.home, ask)).code, 0);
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

  assert.equal(again.code, 3, "the judge has not seen the new commit");
  assert.match(again.hint!, /lth judge 6/);
});
