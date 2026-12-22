import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isTestFile } from "../src/judge-carry.ts";
import { cycle } from "./harness.ts";
import { gate } from "./harness-judge.ts";
import { git } from "./helpers.ts";

type C = ReturnType<typeof cycle>;

/** A green run of the whole suite, as lth test records it, on HEAD. */
const green = (c: C) =>
  writeFileSync(
    join(c.dir(), "test-run.json"),
    JSON.stringify({ head: c.head(), command: "node --test", exit: 0, summary: "ℹ fail 0", at: "" }),
  );

/** Built and judged, every criterion met. */
function judged(t: Parameters<typeof cycle>[0]) {
  const c = cycle(t);

  c.built();
  assert.equal(c.judge().code, 0);

  return c;
}

test("after a clean rebase the earlier verdict holds, once a green test run is recorded on the new HEAD", (t) => {
  const c = judged(t);
  const branch = git(c.repo, c.env, "rev-parse", "--abbrev-ref", "HEAD").trim();
  const judgedHead = c.head();

  git(c.repo, c.env, "checkout", "-q", "main");
  c.commit("z.txt", "elsewhere\n", "feat(forge): z");
  git(c.repo, c.env, "checkout", "-q", branch);
  git(c.repo, c.env, "rebase", "-q", "main");
  assert.notEqual(c.head(), judgedHead);

  assert.match(gate(c).problem ?? "", /green test run/, "no run on the new HEAD yet");

  green(c);

  assert.equal(gate(c).problem, undefined);
});

test("a commit touching only tests keeps the verdict with a green run; one touching any other file needs the judge", (t) => {
  const c = judged(t);

  c.commit("a.test.ts", "// a test\n", "test(forge): a");
  green(c);

  assert.equal(gate(c).problem, undefined, "only a test changed");

  c.commit("b.txt", "b\n");
  green(c);

  assert.match(gate(c).problem ?? "", /not this commit/);
  assert.match(gate(c).hint ?? "", /lth judge 6/);
});

test("a test file is one under a test folder, or named as a test, by the usual conventions", () => {
  for (const f of [
    "test/a.ts",
    "src/__tests__/a.js",
    "tests/x.py",
    "spec/a_spec.rb",
    "src/a.test.ts",
    "web/a.spec.tsx",
    "pkg/a_test.go",
    "test_a.py",
  ]) {
    assert.ok(isTestFile(f), f);
  }

  for (const f of ["src/a.ts", "src/contest.ts", "latest/a.ts", "src/testing.ts", "docs/test.md.bak/x"]) {
    assert.ok(!isTestFile(f), f);
  }
});

test("lth judge on a commit whose change outside the tests was judged, with a green run, keeps that verdict: no new round", (t) => {
  const c = judged(t);
  const first = c.head();
  const runs = c.inputs().length;

  c.commit("a.test.ts", "// a test\n", "test(forge): a");

  assert.equal(c.judge().data.head, c.head(), "without a green run the judge runs again");
  assert.equal(c.inputs().length, runs + 1);

  c.commit("b.test.ts", "// b test\n", "test(forge): b");
  green(c);

  const kept = c.judge();

  assert.equal(kept.code, 0);
  assert.notEqual(kept.data.carried, undefined);
  assert.equal(c.inputs().length, runs + 1, "the judge did not run");
  assert.notEqual(first, c.head());
});
