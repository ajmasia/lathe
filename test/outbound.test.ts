import { test } from "node:test";
import assert from "node:assert/strict";
import { diffChunks, gitActions } from "../src/outbound.ts";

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
