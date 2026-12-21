import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ciState } from "../src/deliver-ci.ts";
import { appendEvent } from "../src/task.ts";
import { answerRed, inReview, pushes } from "./harness-deliver.ts";

test("lth pr checks answers green only when every required check has reported and passed, and only those it requires", (t) => {
  const c = inReview(t);

  c.mem.checks[c.mem.pulls[0]!.headSha] = [{ name: "test", state: "success" }];
  c.mem.required.main = ["test", "e2e"];

  const missing = c.checks();

  assert.equal(missing.code, 3);
  assert.equal(missing.data.state, "missing");
  assert.deepEqual(missing.data.missing, ["e2e"]);
  assert.equal(missing.data.requiredFrom, "branch protection");

  c.mem.checks[c.mem.pulls[0]!.headSha]!.push({ name: "e2e", state: "success" });

  assert.equal(c.checks().code, 0);

  // Required checks come from the repo's config when the forge does not say.
  delete c.mem.required.main;
  c.config("forge.required_checks", "test, build");

  const configured = c.checks();

  assert.equal(configured.data.state, "missing");
  assert.equal(configured.data.requiredFrom, "config");
  assert.deepEqual(configured.data.missing, ["build"]);
});

test("lth pr checks reads required checks from the pull request's own base, even when it moved", (t) => {
  const c = inReview(t);

  c.mem.pulls[0]!.base = "release";
  c.mem.required.release = ["e2e"];
  c.mem.checks[c.mem.pulls[0]!.headSha] = [{ name: "test", state: "success" }];

  const r = c.checks();

  assert.equal(r.data.state, "missing");
  assert.deepEqual(r.data.missing, ["e2e"]);
});

test("lth pr checks --wait waits for a late check, and while none has started, up to the timeout", (t) => {
  const c = inReview(t);

  process.env.LTH_POLL_MS = "100";

  for (const runs of [[], [{ name: "lint", state: "pending" as const }]]) {
    c.mem.checks[c.mem.pulls[0]!.headSha] = runs;

    const started = Date.now();
    const r = c.checks({ wait: true, timeout: 0.4 });

    assert.equal(r.code, 3);
    assert.equal(r.data.state, runs.length === 0 ? "none" : "pending");
    assert.ok(Date.now() - started >= 250, "it waited");
  }
});

test("lth pr checks says, with a failure, that the branch is behind its base: update it, fix nothing", (t) => {
  const c = inReview(t);
  const head = c.mem.pulls[0]!.headSha;

  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  c.mem.bases.main = { baseSha: "c".repeat(40), behindBy: 2 };

  const r = c.checks();

  assert.equal(r.code, 3);
  assert.equal(r.data.state, "failing");
  assert.deepEqual(r.data.base, { branch: "main", behindBy: 2, redOnBase: [] });
  assert.equal(r.data.cause, "stale-base");
  assert.match(r.hint!, /2 commits behind main/);
  assert.match(r.hint!, /fix nothing/);
});

test("a push that answers a stale-base or a failure of the change is an attempt, recorded with what it answers", (t) => {
  const c = inReview(t);

  answerRed(c, "stale-base", 1);
  answerRed(c, "red-on-base", 2);
  answerRed(c, "unknown", 3);

  const [first, rebase, notOurs, fix] = pushes(c);

  assert.equal(first!.attempt, undefined, "the pull request's first commit is no attempt");
  assert.equal(rebase!.attempt, 1);
  assert.equal(rebase!.answers, "stale-base");
  assert.equal(notOurs!.attempt, undefined, "red on the base too is the user's, not an attempt");
  assert.equal(fix!.attempt, 2);
  assert.equal(fix!.answers, "unknown");
});

test("a push is counted by the cause CI had when it was last read, not the first time", (t) => {
  const c = inReview(t);
  const base = "c".repeat(40);
  let head = c.mem.pulls[0]!.headSha;

  // Red on the base first, then the base is fixed and moves on: the push answers the stale base.
  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  c.mem.checks[base] = [{ name: "test", state: "failure" }];
  c.mem.bases.main = { baseSha: base, behindBy: 0 };
  assert.equal(c.checks().data.cause, "red-on-base");
  c.mem.checks[base] = [];
  c.mem.bases.main = { baseSha: base, behindBy: 1 };
  assert.equal(c.checks().data.cause, "stale-base");
  c.commit("rebased.txt", "r\n");
  c.push();
  assert.equal(pushes(c).at(-1)!.attempt, 1);

  // Read as the change's, run again and red again: the user's, so the push after it is no attempt.
  head = c.mem.pulls[0]!.headSha = c.head();
  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  c.mem.bases.main = { baseSha: base, behindBy: 0 };
  assert.equal(c.checks().data.cause, "unknown");
  // Its rerun, long enough ago for its result to be the latest.
  appendEvent(c.dir(), { event: "ci-rerun", sha: head, runs: 1, at: "2026-01-01T00:00:00Z" });
  assert.equal(c.checks().data.cause, "red-after-rerun");
  c.commit("after-rerun.txt", "a\n");
  c.push();
  assert.equal(pushes(c).at(-1)!.attempt, undefined);
});

test("a push after a red that turned green on a rerun answers no red", (t) => {
  const c = inReview(t);
  const head = c.mem.pulls[0]!.headSha;

  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  c.mem.bases.main = { baseSha: "c".repeat(40), behindBy: 0 };
  assert.equal(c.checks().data.cause, "unknown");
  c.mem.checks[head] = [{ name: "test", state: "success" }];
  assert.equal(c.checks().code, 0);

  c.commit("review.txt", "r\n");
  c.push();
  assert.equal(pushes(c).at(-1)!.attempt, undefined);
});

test("after three attempts that did not turn CI green, lth pr checks hands the task to the user; a green starts again", (t) => {
  const c = inReview(t);

  for (const n of [1, 2, 3]) answerRed(c, "stale-base", n);

  const head = c.mem.pulls[0]!.headSha;

  c.mem.checks[head] = [{ name: "test", state: "failure" }];

  const r = c.checks();

  assert.equal(r.code, 3);
  assert.equal(r.data.cause, "stale-base");
  assert.equal(r.data.attempts, 3);
  assert.match(r.hint!, /hand it to the user/);
  assert.doesNotMatch(r.hint!, /update it onto/);

  // Green on a later commit: the next red starts a new loop.
  c.commit("green.txt", "g\n");
  c.push();
  c.mem.pulls[0]!.headSha = c.head();
  c.mem.checks[c.head()] = [{ name: "test", state: "success" }];
  assert.equal(c.checks().code, 0);

  answerRed(c, "stale-base", 4);
  assert.equal(pushes(c).at(-1)!.attempt, 1);
});

test("lth pr checks says which failing checks are red on the base's last commit too: not this change's", (t) => {
  const c = inReview(t);
  const head = c.mem.pulls[0]!.headSha;
  const base = "c".repeat(40);

  c.mem.checks[head] = [
    { name: "test", state: "failure" },
    { name: "lint", state: "success" },
  ];
  c.mem.checks[base] = [
    { name: "test", state: "failure" },
    { name: "lint", state: "failure" },
  ];
  c.mem.bases.main = { baseSha: base, behindBy: 0 };

  const r = c.checks();

  assert.deepEqual(r.data.base, { branch: "main", behindBy: 0, redOnBase: ["test"] });
  assert.equal(r.data.cause, "red-on-base");
  assert.match(r.hint!, /red on main too/);

  // One failure of its own besides: that one is still to look at.
  c.mem.checks[head]!.push({ name: "e2e", state: "failure" });

  const mixed = c.checks();

  assert.deepEqual(mixed.data.base.redOnBase, ["test"]);
  assert.equal(mixed.data.cause, "unknown");
  assert.match(mixed.hint!, /e2e/);
});

test("lth pr checks says the base is unknown when the forge cannot compare, and still classifies nothing as stale", (t) => {
  const c = inReview(t);

  c.mem.forgeBase.of = undefined;
  c.mem.checks[c.mem.pulls[0]!.headSha] = [{ name: "test", state: "failure" }];

  const r = c.checks();

  assert.deepEqual(r.data.base, { branch: "main", behindBy: null, redOnBase: [] });
  assert.equal(r.data.cause, "unknown");
  assert.match(r.hint!, /--rerun/);
});

test("lth pr checks --rerun runs a failure again once per commit; red again goes to the user", (t) => {
  const c = inReview(t);
  const head = c.mem.pulls[0]!.headSha;

  c.mem.checks[head] = [{ name: "test", state: "success" }];

  const green = c.checks({ rerun: true });

  assert.equal(green.code, 3, "nothing failing: nothing to run again");
  assert.deepEqual(c.mem.reruns, []);

  c.mem.checks[head] = [{ name: "test", state: "failure" }];

  const first = c.checks({ rerun: true });

  assert.equal(first.code, 0);
  assert.deepEqual(first.data, { sha: head, runs: 1, next: "lth pr checks 6 --wait" });
  assert.deepEqual(c.mem.reruns, [head]);
  assert.match(c.events(), /"event":"ci-rerun"/);

  // Past the grace the rerun had: the failure read now is the rerun's own.
  const events = c.events().replace(/"at":"[^"]+"(?=,"event":"ci-rerun")/, '"at":"2000-01-01T00:00:00.000Z"');

  writeFileSync(join(c.dir("6"), "events.jsonl"), events);

  const after = c.checks();

  assert.equal(after.data.rerun, true);
  assert.equal(after.data.cause, "red-after-rerun");
  assert.match(after.hint!, /hand it to the user/);

  const again = c.checks({ rerun: true });

  assert.equal(again.code, 3);
  assert.match(again.error!, /already ran again/);
  assert.deepEqual(c.mem.reruns, [head], "never twice on the same commit");
});

test("lth pr checks --wait right after a rerun waits for it instead of reading the old failure, and a rerun can turn green", (t) => {
  const c = inReview(t);
  const head = c.mem.pulls[0]!.headSha;

  process.env.LTH_POLL_MS = "50";
  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  assert.equal(c.checks({ rerun: true }).code, 0);

  // The forge still shows the old failure: the rerun has not started yet.
  const started = Date.now();
  const waiting = c.checks({ wait: true, timeout: 0.4 });

  assert.ok(Date.now() - started >= 300, "it waited for the rerun");
  assert.equal(waiting.data.state, "failing");
  assert.equal(waiting.data.cause, "rerun-starting", "the old failure is not red again yet");
  assert.match(waiting.hint!, /--wait/);
  assert.equal(c.checks().data.cause, "rerun-starting", "nor without a wait");

  const twice = c.checks({ rerun: true });

  assert.equal(twice.code, 3);
  assert.match(twice.hint!, /--wait/, "a second rerun inside the grace points to a wait, not to the user");

  c.mem.checks[head] = [{ name: "test", state: "success" }];

  assert.equal(c.checks({ wait: true, timeout: 5 }).code, 0, "the rerun turned it green");
});

test("lth pr checks --wait with required checks and none started yet waits up to the timeout, never calls them missing", (t) => {
  const c = inReview(t);

  process.env.LTH_POLL_MS = "50";
  c.mem.checks[c.mem.pulls[0]!.headSha] = [];
  c.mem.required.main = ["test"];

  const started = Date.now();
  const r = c.checks({ wait: true, timeout: 0.5, missingAfter: 0.1 });

  assert.ok(Date.now() - started >= 400, "it waited up to the timeout");
  assert.doesNotMatch(r.hint!, /may never report/);
});

test("lth pr checks --rerun says so when the forge had no failed run to start again", (t) => {
  const c = inReview(t);
  const head = c.mem.pulls[0]!.headSha;

  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  c.mem.hub.rerunFailed = () => 0;

  const r = c.checks({ rerun: true });

  assert.equal(r.code, 3);
  assert.match(r.error!, /no failed run/);
  assert.doesNotMatch(c.events(), /ci-rerun/);
});

test("lth pr checks --wait names a required check still missing a while after the others settled, without waiting on", (t) => {
  const c = inReview(t);

  process.env.LTH_POLL_MS = "50";
  c.mem.checks[c.mem.pulls[0]!.headSha] = [{ name: "test", state: "success" }];
  c.mem.required.main = ["test", "e2e"];

  const started = Date.now();
  const r = c.checks({ wait: true, timeout: 30, missingAfter: 0.2 });

  assert.equal(r.code, 3);
  assert.equal(r.data.state, "missing");
  assert.deepEqual(r.data.missing, ["e2e"]);
  assert.match(r.hint!, /e2e/);
  assert.match(r.hint!, /may never report/);
  assert.ok(Date.now() - started < 5000, "it stopped well before the timeout");
});

test("CI is typed: a failure, a pending check, a required check not reported, none, and green", () => {
  const ok = { name: "test", state: "success" as const };

  assert.deepEqual(ciState([ok, { name: "lint", state: "failure" }], ["test"]).state, "failing");
  assert.deepEqual(ciState([ok, { name: "lint", state: "pending" }], []).state, "pending");
  assert.deepEqual(ciState([ok], ["test", "e2e"]), { state: "missing", missing: ["e2e"] });
  assert.deepEqual(ciState([], []).state, "none");
  assert.deepEqual(ciState([ok, { name: "docs", state: "skipped" }], ["test"]).state, "green");
});
