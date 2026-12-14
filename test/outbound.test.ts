import { test } from "node:test";
import assert from "node:assert/strict";
import { commandWords, diffChunks, gitActions } from "../src/outbound.ts";

test("git commit and push are recognised by their words", () => {
  assert.deepEqual(
    gitActions("git add . && git commit -F msg.txt").map((a) => a.action),
    ["commit"],
  );
  assert.deepEqual(
    gitActions("git -C sub push origin main").map((a) => a.action),
    ["push"],
  );
  assert.deepEqual(
    gitActions("/usr/bin/git commit -m x; git push").map((a) => a.action),
    ["commit", "push"],
  );
  assert.deepEqual(gitActions("echo git commit is fine | cat"), []);
  assert.deepEqual(gitActions("git log --grep push"), []);
});

test("a diff's added lines become chunks at their line in the new file", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -3,0 +4,2 @@",
    "+one",
    "+two",
    "@@ -10 +12 @@",
    "-old",
    "+new",
  ].join("\n");

  assert.deepEqual(diffChunks(diff), [
    { where: "src/a.ts", line: 4, text: "one\ntwo" },
    { where: "src/a.ts", line: 12, text: "new" },
  ]);
});

test("command words keep quoted text whole and mark the separators", () => {
  assert.deepEqual(commandWords(`git commit -m "fix: a; b" && echo 'x y'|cat`), [
    "git",
    "commit",
    "-m",
    "fix: a; b",
    "&&",
    "echo",
    "x y",
    "|",
    "cat",
  ]);
});

test("git behind a wrapper word, in a group or a condition, is recognised", () => {
  for (const command of [
    "timeout 60 git push",
    "env A=1 git push",
    "sudo git push",
    "rtk git push",
    "rtk bypass git push",
    "{ git push; }",
    "if git commit -m x; then :; fi",
    "nice -n 5 git push",
    "command git push",
  ]) {
    assert.equal(gitActions(command).length, 1, command);
  }
});

test("git -C names the folder the action is checked in, quoted paths with spaces included", () => {
  assert.deepEqual(
    gitActions('git -C "/a b" commit -m x').map((a) => [a.action, a.dir]),
    [["commit", "/a b"]],
  );
  assert.equal(gitActions("git push").at(0)?.dir, undefined);
});

test("a git add before a commit in the same command is noted", () => {
  assert.equal(gitActions("git add -A && git commit -m x").at(-1)?.afterAdd, true);
  assert.equal(gitActions("git commit -m x").at(-1)?.afterAdd, false);
});

test("an added line that starts with ++ is content, not a file header", () => {
  const diff = ["--- a/a.txt", "+++ b/a.txt", "@@ -0,0 +1,2 @@", "+++ secret", "+ok"].join("\n");

  assert.deepEqual(diffChunks(diff), [{ where: "a.txt", line: 1, text: "++ secret\nok" }]);
});
