import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDeclined } from "../src/review.ts";
import { reviewAll, runLenses } from "../src/review-all.ts";
import { call, cycle } from "./harness.ts";
import { git, tempDir } from "./helpers.ts";

type T = Parameters<typeof cycle>[0];

/** A finding on a.txt's first line, as the stand-in reviewer gives it; `extra` changes any field. */
const finding = (extra: Record<string, unknown> = {}) => ({
  title: "a.txt greets the wrong world",
  severity: "blocker",
  kind: "technical",
  class: "wrong-data",
  quote: { path: "a.txt", line: 1, text: "hello world" },
  confirm: "read a.txt",
  scenario: "a reader expects a greeting to the user",
  ...extra,
});

/** A task built and judged, its base holding old.txt, ready for review. */
function judged(t: T) {
  const c = cycle(t);

  c.commit("old.txt", "older code\n", "feat(forge): old");
  git(c.repo, c.env, "push", "-q", "origin", "main");
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "HEAD");
  c.built();
  c.judge();

  return c;
}

test("the lenses run at once, each in its own lth", (t) => {
  const dir = tempDir(t);
  const bin = join(dir, "lth.js");

  // A stand-in lth that says when it started and ended, a while apart.
  writeFileSync(
    bin,
    `const start = Date.now(); setTimeout(() => process.stdout.write(JSON.stringify({ ok: true, code: 0, data: { lens: process.argv[5], start, end: Date.now() } })), 600);`,
  );

  const runs = runLenses("6", dir, [{ lens: "code" }, { lens: "security" }], process.env, bin).map((r) => JSON.parse(r.out).data);

  assert.deepEqual(
    runs.map((r: { lens: string }) => r.lens),
    ["code", "security"],
  );
  assert.ok(runs[0].start < runs[1].end && runs[1].start < runs[0].end, "both ran at the same time");
});

test("lth review --all runs the tier's lenses on one commit, in one round, each with its own declines", (t) => {
  const c = judged(t);
  const asked: { lens: string; declined?: string }[] = [];
  const run = (_issue: string, _cwd: string, runs: { lens: "code" | "security"; declined?: string }[]) =>
    runs.map(({ lens, declined }) => {
      asked.push({ lens, ...(declined ? { declined } : {}) });

      return { lens, code: 0, out: JSON.stringify(c.review(lens, [], {}, parseDeclined(declined))) };
    });

  const all = call(() => reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, undefined, process.env, run));

  assert.equal(all.code, 0, JSON.stringify(all));
  assert.deepEqual(asked, [{ lens: "code" }, { lens: "security" }]);
  assert.equal(c.state().reviewRound.n, 1, "one round covers both");

  assert.equal(
    call(() => reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, undefined, process.env, run)).data.ran.length,
    0,
    "nothing left to run",
  );
});

test("the same defect raised by both lenses is one finding", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);
  c.review("security", [finding({ title: "the wrong world is greeted in a.txt", scenario: "a leak of the greeting" })]);

  assert.deepEqual(c.sealed("review-security.json").findings, []);
  assert.match(c.sealed("review-security.json").dropped[0].why, /the same defect as C1-1/);
});

test("a blocker with no place in the code, or no scenario, is a question", (t) => {
  const c = judged(t);

  assert.equal(c.review("code", [finding({ quote: undefined, title: "somewhere" }), finding({ scenario: "" })]).code, 0);
  assert.deepEqual(
    c.sealed("review-code.json").findings.map((f: { kind: string }) => f.kind),
    ["question", "question"],
  );
});

test("a finding on lines the change does not add is a note, never a blocker", (t) => {
  const c = judged(t);
  const ran = c.review("code", [finding({ quote: { path: "old.txt", line: 1, text: "older code" }, title: "old code is wrong" })]);

  assert.equal(ran.code, 0, JSON.stringify(ran));
  assert.equal(c.sealed("review-code.json").findings[0].older, true);
});

test("each blocker is verified apart: a confirmed one blocks, a refuted one is listed with its reason, an unproven one is a question", (t) => {
  const c = judged(t);
  const verdicts = { "a.txt greets the wrong world": "confirmed", "refuted one": "refuted", "unproven one": "unproven" };
  const ran = c.review(
    "code",
    [
      finding(),
      finding({ title: "refuted one", class: "race", scenario: "r" }),
      finding({ title: "unproven one", class: "leak", scenario: "u" }),
    ],
    { FAKE_VERIFY: JSON.stringify(verdicts) },
  );

  assert.equal(ran.code, 3);

  const sealed = c.sealed("review-code.json");

  assert.deepEqual(
    sealed.findings.map((f: { title: string; kind: string; verified: string }) => [f.title, f.kind, f.verified]),
    [
      ["a.txt greets the wrong world", "technical", "the verifier: confirmed"],
      ["unproven one", "question", "unproven: the verifier: unproven"],
    ],
  );
  assert.deepEqual(
    sealed.refuted.map((f: { title: string; why: string }) => [f.title, f.why]),
    [["refuted one", "the verifier: refuted"]],
  );
  assert.equal(c.inputs().filter((i: { kind: string }) => i.kind === "verify").length, 3, "one verifier per blocker");
});

test("a verifier that cannot answer fails the review: nothing passes unverified", (t) => {
  const c = judged(t);
  const ran = c.review("code", [finding()], { FAKE_VERIFY: JSON.stringify({ "a.txt greets the wrong world": "fail" }) });

  assert.equal(ran.code, 3);
  assert.match(ran.error ?? "", /could not verify/);
});
