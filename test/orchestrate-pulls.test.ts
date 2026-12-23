import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PullRequest } from "../src/contract.ts";
import { orchestrator } from "./harness-orchestrate.ts";

type T = Parameters<typeof orchestrator>[0];

/** Task 6 in review with its pull request #100 on the forge, the clock in the test's hands, and the branches the forge was asked about. */
function inReview(t: T) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

  const o = orchestrator(t);
  const asked: string[] = [];
  const answer = o.mem.hub.pullRequest;
  const forge = { down: false };

  o.mem.hub.pullRequest = (head) => {
    asked.push(head);

    if (forge.down) throw new Error("connect ETIMEDOUT");

    return answer(head);
  };

  /** Puts a task in a state, with its pull request's number when it has one. */
  const put = (issue: string, state: string, pr?: string) =>
    writeFileSync(join(o.dir(issue), "state.json"), JSON.stringify({ ...o.state(issue), state, ...(pr ? { pr } : {}) }));

  o.start("6");

  const { branch } = o.state("6");
  const { number } = o.mem.hub.createPullRequest({ title: "t", body: "b", head: branch, base: "main", draft: false, assignee: "jroe" });

  put("6", "in_review", number);

  const pull: PullRequest = o.mem.pulls[0]!;
  const minute = () => t.mock.timers.tick(60_000);

  return { ...o, put, asked, forge, branch, pull, minute };
}

const reasons = (waits: { issue: string; reason: string }[]) => waits.map((w) => [w.issue, w.reason]);

test("a task whose pull request is merged gives a merged wait, once, naming it; one still open gives none", (t) => {
  const o = inReview(t);

  assert.equal(o.wait().code, 3, "open: nothing to say");

  o.pull.state = "merged";
  o.minute();

  const r = o.wait();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(reasons(r.data.waits), [["6", "merged"]]);
  assert.deepEqual(r.data.waits[0].pr, { number: o.pull.number, url: o.pull.url });
  assert.match(o.notes(), /task 6 \(merged/);
  assert.equal(o.state("6").state, "in_review", "the wait closes nothing");

  o.minute();
  assert.equal(o.wait().code, 3, "said once");
});

test("a pull request closed without a merge gives a closed wait, once, and no merged; the task stays as it is", (t) => {
  const o = inReview(t);

  o.pull.state = "closed";
  assert.deepEqual(reasons(o.waits()), [["6", "closed"]]);
  assert.equal(o.state("6").state, "in_review");

  o.minute();
  assert.deepEqual(o.waits(), [], "said once");

  // Reopened and merged after all: that is news.
  o.pull.state = "merged";
  o.minute();
  assert.deepEqual(reasons(o.waits()), [["6", "merged"]]);
});

test("the forge is asked at most once a minute, within a wait and from one wait to the next", (t) => {
  const o = inReview(t);

  o.wait();
  assert.equal(o.asked.length, 1);

  o.pull.state = "merged";
  t.mock.timers.tick(59_000);
  assert.deepEqual(o.waits(), []);
  assert.equal(o.asked.length, 1, "a new wait does not start the minute again");

  t.mock.timers.tick(1_000);
  assert.deepEqual(reasons(o.waits()), [["6", "merged"]]);
  assert.equal(o.asked.length, 2);

  // One wait that polls several times, on the real clock: set back from the last ask, it asks at once, then waits.
  t.mock.timers.reset();
  process.env.LTH_POLL_MS = "20";
  o.asked.length = 0;
  o.wait(0.3);
  assert.equal(o.asked.length, 1);
});

test("the forge is asked only about tasks delivering or in review that have a pull request", (t) => {
  const o = inReview(t);

  o.start("7");

  for (const state of ["building", "built", "blocked", "done"]) {
    o.put("6", state);
    o.minute();
    o.wait();
  }

  o.put("7", "delivering");
  o.minute();
  o.wait();
  assert.deepEqual(o.asked, [], "no pull request, or not delivered yet");

  o.put("6", "delivering");
  o.minute();
  o.wait();
  assert.deepEqual(o.asked, [o.branch]);
});

test("a forge that does not answer gives no wait, and a warning when the wait returns, until it answers", (t) => {
  const o = inReview(t);

  o.pull.state = "merged";
  o.forge.down = true;

  const silent = o.wait();

  assert.equal(silent.code, 3, JSON.stringify(silent));
  assert.equal(silent.data.warnings.length, 1);
  assert.match(silent.data.warnings[0], /task 6: the forge did not answer.*ETIMEDOUT/);

  // Another task's news, within the minute: it still has not answered.
  o.start("7");
  o.criteria("7");
  o.move("7", "aligned", "blocked");

  const other = o.wait();

  assert.deepEqual(reasons(other.data.waits), [["7", "blocked"]]);
  assert.match(other.data.warnings[0], /task 6/);

  o.forge.down = false;
  o.minute();

  const back = o.wait();

  assert.deepEqual(reasons(back.data.waits), [["6", "merged"]], "asked again, nothing lost");
  assert.equal(back.data.warnings, undefined);
});
