import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { specHash, verdictGate } from "../src/judge.ts";
import { changeId, isTestFile } from "../src/judge-carry.ts";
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
  // The base moved on the forge too: the branch was rebased onto what the pull request is measured against.
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "main");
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

test("from a folder below the top, a commit changing code still needs the judge (C1-1)", (t) => {
  const c = judged(t);

  mkdirSync(join(c.repo, "src"));
  c.commit("src/b.ts", "export const b = 1;\n");
  green(c);

  const below = verdictGate(c.dir(), "6", c.head(), specHash(c.mem.hub, c.dir(), "6"), { checkout: join(c.repo, "src"), base: "main" });

  assert.match(below.problem ?? "", /not this commit/);
});

test("a commit that changes only whitespace in code still needs the judge (C1-2)", (t) => {
  const c = judged(t);

  c.commit("a.txt", "hello  world\n");
  green(c);

  assert.match(gate(c).problem ?? "", /not this commit/);
});

test("a task whose commits the base already holds has no change to carry (S1-3)", (t) => {
  const c = judged(t);
  const branch = git(c.repo, c.env, "rev-parse", "--abbrev-ref", "HEAD").trim();

  git(c.repo, c.env, "checkout", "-q", "main");
  git(c.repo, c.env, "merge", "-q", "--ff-only", branch);
  git(c.repo, c.env, "checkout", "-q", branch);
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "main");

  assert.equal(changeId(c.repo, "main", c.head()), undefined);
});

test("a verdict with a criterion unverifiable is judged again on the next commit, which may add its test (C1-3)", (t) => {
  const c = cycle(t);

  c.built();
  c.judge({ FAKE_JUDGE_SKIP_TESTS: "1" });

  const runs = c.inputs().length;

  c.commit("a.test.ts", "// a test\n", "test(forge): a");
  green(c);
  c.judge();

  assert.equal(c.inputs().length, runs + 1, "the judge ran again");
});

test("rebased onto a local base the forge does not have, the commits only it holds are the task's: the judge runs again (S2-1)", (t) => {
  const c = judged(t);
  const branch = git(c.repo, c.env, "rev-parse", "--abbrev-ref", "HEAD").trim();

  git(c.repo, c.env, "checkout", "-q", "main");
  c.commit("n.txt", "never pushed\n", "feat(forge): n");
  git(c.repo, c.env, "checkout", "-q", branch);
  git(c.repo, c.env, "rebase", "-q", "main");
  green(c);

  assert.match(gate(c).problem ?? "", /not this commit/);
});

test("a commit that changes only bytes that are not UTF-8 in code still needs the judge (C2-1)", (t) => {
  const c = judged(t);

  writeFileSync(join(c.repo, "l.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  git(c.repo, c.env, "add", "l.txt");
  git(c.repo, c.env, "commit", "-q", "-m", "feat(forge): l");
  green(c);
  // A new verdict on the Latin-1 file, then one byte of it changed.
  assert.equal(c.judge().code, 0);
  writeFileSync(join(c.repo, "l.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe8, 0x0a]));
  git(c.repo, c.env, "commit", "-q", "-am", "fix(forge): l");
  green(c);

  assert.match(gate(c).problem ?? "", /not this commit/);
});

test("with diff.submodule=log in the user's config, a submodule moved to another commit is a change (C2-2, S2-2)", (t) => {
  const c = judged(t);

  const link = (sha: string) => {
    git(c.repo, c.env, "update-index", "--add", "--cacheinfo", `160000,${sha},lib`);
    git(c.repo, c.env, "commit", "-q", "-m", "feat(forge): lib");
  };

  git(c.repo, c.env, "config", "diff.submodule", "log");
  link("1".repeat(40));

  const before = changeId(c.repo, "main", c.head());

  link("2".repeat(40));

  assert.notEqual(before, undefined);
  assert.notEqual(changeId(c.repo, "main", c.head()), before);
});

test("after a clean rebase onto a base that changed another part of a file the task edits, the verdict holds (C3-1)", (t) => {
  const c = cycle(t);
  const lines = (from: number) => Array.from({ length: 20 }, (_, i) => `line ${i + from}`).join("\n") + "\n";

  c.commit("shared.txt", lines(1), "feat(forge): shared");
  git(c.repo, c.env, "push", "-q", "origin", "main");
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "HEAD");
  c.built();
  c.commit("shared.txt", lines(1) + "the task's line\n", "feat(forge): the task's line");
  assert.equal(c.judge().code, 0);

  const branch = git(c.repo, c.env, "rev-parse", "--abbrev-ref", "HEAD").trim();

  git(c.repo, c.env, "checkout", "-q", "main");
  c.commit("shared.txt", "the base's line\n" + lines(1).split("\n").slice(1).join("\n"), "feat(forge): the base's line");
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "main");
  git(c.repo, c.env, "checkout", "-q", branch);
  git(c.repo, c.env, "rebase", "-q", "main");
  green(c);

  assert.equal(gate(c).problem, undefined);
});

/** The task's branch, with main given `base` first: the files main holds when the task starts from it. */
function startingFrom(t: Parameters<typeof cycle>[0], base: Record<string, string>) {
  const c = judged(t);
  const branch = git(c.repo, c.env, "rev-parse", "--abbrev-ref", "HEAD").trim();

  git(c.repo, c.env, "checkout", "-q", "main");

  for (const [path, text] of Object.entries(base)) c.commit(path, text, `feat(forge): ${path}`);

  git(c.repo, c.env, "checkout", "-q", branch);
  git(c.repo, c.env, "rebase", "-q", "main");
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "main");

  return { ...c, branch, id: () => changeId(c.repo, "main", c.head()) };
}

const block = ["section {", "  one", "  two", "  three", "}", "", "# end"];

test("a commit that moves one of the task's lines to another place with the same context needs the judge again (#184)", (t) => {
  const lines = [...block, "a()", "b()", "c()", "d()", "e()", ...block];
  const c = startingFrom(t, { "cfg.txt": lines.join("\n") + "\n" });
  const at = (n: number) => [...lines.slice(0, n), "  restrict", ...lines.slice(n)].join("\n") + "\n";

  c.commit("cfg.txt", at(4), "feat(forge): restrict the first section");

  const first = c.id();

  c.commit("cfg.txt", at(16), "fix(forge): restrict the second section");

  assert.notEqual(first, undefined);
  assert.notEqual(c.id(), first);
});

test("a clean rebase onto a base that changed the line git names after @@ keeps the verdict (#184)", (t) => {
  const body = Array.from({ length: 12 }, (_, n) => `  step${n}();`);
  const c = startingFrom(t, { "f.js": ["function f(a) {", ...body, "}"].join("\n") + "\n" });

  c.commit("f.js", ["function f(a) {", ...body.slice(0, 8), "  check();", ...body.slice(8), "}"].join("\n") + "\n", "feat(forge): check");

  const before = c.id();

  git(c.repo, c.env, "checkout", "-q", "main");
  c.commit("f.js", ["function f(b) {", ...body, "}"].join("\n") + "\n", "refactor(forge): rename the argument");
  git(c.repo, c.env, "checkout", "-q", c.branch);
  git(c.repo, c.env, "rebase", "-q", "main");
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "main");

  assert.notEqual(before, undefined);
  assert.equal(c.id(), before);
});

test("a change to the text after a bare carriage return on a line the task adds needs the judge again (#184)", (t) => {
  const c = startingFrom(t, {});

  c.commit("cr.txt", "x\rindex 0123abc..4567def first\n", "feat(forge): cr");

  const first = c.id();

  c.commit("cr.txt", "x\rindex 0123abc..4567def second\n", "fix(forge): cr");

  assert.notEqual(first, undefined);
  assert.notEqual(c.id(), first);
});
