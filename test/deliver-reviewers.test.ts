import { test } from "node:test";
import assert from "node:assert/strict";
import { cycle } from "./harness.ts";
import { onBase } from "./harness-deliver.ts";
import { ownerRules, owns, prSetProblem } from "../src/deliver-reviewers.ts";

test("reviewers are proposed with where they come from, never the user, and only an approved --reviewer is asked", (t) => {
  const c = cycle(t);

  onBase(c, { ".github/CODEOWNERS": "* @everyone-else\n*.txt @JRoe @ana @acme/web someone@example.invalid # why\n" });
  c.config("pr.reviewers", "@ana, bob jroe");
  c.mem.reviews.pulls = [
    { number: "9", files: ["a.txt"], reviewers: ["cris", "jroe", "bob"] },
    { number: "8", files: ["a.txt", "b.txt"], reviewers: ["cris"] },
    { number: "7", files: ["other.txt"], reviewers: ["dana"] },
  ];
  c.ready();

  const preview = c.pr();

  assert.deepEqual(preview.data.proposedReviewers, [
    { reviewer: "ana", from: ["CODEOWNERS: a.txt", "pr.reviewers"] },
    { reviewer: "acme/web", from: ["CODEOWNERS: a.txt"] },
    { reviewer: "bob", from: ["pr.reviewers", "reviewed #9"] },
    { reviewer: "cris", from: ["reviewed #9, #8"] },
  ]);
  assert.deepEqual(preview.data.reviewers, [], "a proposal asks nobody");
  // The user's OK rests on it: GitHub asks the code owners by itself, whatever --reviewer names.
  assert.match(preview.error ?? "", /GitHub itself asks the CODEOWNERS/);
  assert.doesNotMatch(preview.error ?? "", /nobody is asked/);

  const named = c.pr({ reviewers: ["@ana", "Ana", "zoe"] });

  assert.deepEqual(named.data.reviewers, ["ana", "zoe"]);
  assert.match(named.hint ?? "", /--reviewer 'ana' --reviewer 'zoe'/);
  // The hash of one preview never covers other reviewers.
  assert.equal(c.pr({ reviewers: ["ana"], approve: preview.data.hash }).code, 3);
  assert.equal(c.pr({ approve: named.data.hash }).code, 3);
  assert.deepEqual(c.mem.pulls, []);

  assert.equal(c.pr({ reviewers: ["me@x"] }).code, 3);
  assert.equal(c.pr({ reviewers: ["JRoe"] }).code, 3, "the user is never a reviewer");

  // One the forge refuses is said, with the way to ask again; the pull request is open all the same.
  c.mem.reviews.refused = ["zoe"];

  const opened = c.pr({ reviewers: ["ana", "zoe"], approve: named.data.hash });

  assert.equal(opened.code, 0, JSON.stringify(opened));
  assert.deepEqual(c.mem.reviews.asked, { "100": ["ana"] });
  assert.deepEqual(opened.data.reviewers, ["ana"]);
  assert.match(opened.data.warning, /lth pr ready '6' --reviewer 'zoe'/);

  // The same command on the open pull request asks nobody, and says who is left.
  assert.deepEqual(c.pr({ reviewers: ["ana", "zoe"] }).data.reviewersNotAsked.names, ["zoe"]);
  assert.deepEqual(c.mem.reviews.asked, { "100": ["ana"] });
});

test("a reviewer the forge refuses is said with its reason, and the others are still asked (#248)", (t) => {
  const c = cycle(t);

  c.ready();
  c.mem.reviews.failed = { "other/web": "not a team of owner", "a.b": "not a GitHub login" };
  c.mem.reviews.refused = ["zoe"];

  const reviewers = ["other/web", "ana", "a.b", "zoe", "bob"];
  const opened = c.pr({ reviewers, approve: c.pr({ reviewers }).data.hash });

  assert.equal(opened.code, 0, JSON.stringify(opened));
  assert.deepEqual(c.mem.reviews.asked, { "100": ["ana", "bob"] });
  assert.deepEqual(opened.data.reviewers, ["ana", "bob"]);

  // The user must see who was refused and why.
  for (const said of ["other/web (not a team of owner)", "a.b (not a GitHub login)", "zoe"])
    assert.ok(opened.data.warning.includes(said), said);
});

test("opened with no --reviewer, a pull request asks nobody; a forge that cannot say who reviewed is named", (t) => {
  const c = cycle(t);

  c.config("pr.reviewers", "ana");
  c.mem.reviews.pulls = undefined;
  c.ready();

  const preview = c.pr();

  assert.equal(preview.data.proposedReviewers.length, 1);
  assert.ok(preview.data.reviewsNotRead);
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
  assert.deepEqual(c.mem.reviews.asked, {});
});

test("CODEOWNERS patterns cover what a forge says they do, in time whatever the pattern", () => {
  const covers: [string, string[], string[]][] = [
    ["*", ["a", "x/y/a.ts"], []],
    ["*.js", ["a.js", "x/y/a.js"], ["a.jsx"]],
    ["/build/logs/", ["build/logs/a", "build/logs/x/a"], ["x/build/logs/a", "build/logs"]],
    ["docs/*", ["docs/a.md"], ["docs/x/a.md", "x/docs/a.md"]],
    ["apps/", ["apps/a", "x/apps/y/a"], ["apps"]],
    ["/docs", ["docs/a", "docs"], ["x/docs/a"]],
    ["**/logs", ["logs/a", "x/y/logs/a"], ["xlogs/a"]],
    ["src/**/test", ["src/test/a", "src/x/y/test/a"], ["src/a"]],
    ["a?.ts", ["ab.ts"], ["a.ts", "a/.ts"]],
  ];

  for (const [pattern, yes, no] of covers) {
    for (const file of yes) assert.ok(owns(pattern, file), `${pattern} covers ${file}`);

    for (const file of no) assert.ok(!owns(pattern, file), `${pattern} does not cover ${file}`);
  }

  const started = Date.now();

  assert.ok(!owns("*a".repeat(200) + "b", "a".repeat(4000)));
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(ownerRules("# all\n\na\\ b/\\#c @x\n/free\n"), [
    { pattern: "a b/#c", owners: ["x"] },
    { pattern: "/free", owners: [] },
  ]);
});

test("a rule with no owners leaves its files with none, and the last rule that covers a file decides", (t) => {
  const c = cycle(t);

  onBase(c, { CODEOWNERS: "* @ana\na.txt\n" });
  c.ready();
  assert.deepEqual(c.pr().data.proposedReviewers, []);
});

test("pr.draft and pr.reviewers take only what lathe can use, and only for the repo", () => {
  assert.equal(prSetProblem(false, "pr.draft", "true"), undefined);
  assert.equal(prSetProblem(false, "pr.reviewers", "@ana, acme/web"), undefined);
  assert.equal(prSetProblem(false, "git.base", "x"), undefined);
  assert.ok(prSetProblem(false, "pr.draft", "yes"));
  assert.ok(prSetProblem(false, "pr.reviewers", "ana;rm"));
  assert.ok(prSetProblem(false, "pr.draft.x", "true"));
  assert.ok(prSetProblem(true, "pr.draft", "true"));
});
