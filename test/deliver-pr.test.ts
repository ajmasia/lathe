import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./helpers.ts";
import { cycle, prBody } from "./harness.ts";
import { shapeProblems } from "../src/deliver-pr.ts";
import { BRANCH, RISK, byHand, ciFix, inReview, stackedPreview } from "./harness-deliver.ts";

test("lth pr create previews the exact title, description and branch, then opens only that, assigned, and the task is in review", (t) => {
  const c = cycle(t);

  c.ready();

  const preview = c.pr({ title: "feat(forge): delivery" });

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.equal(preview.data.title, "feat(forge): delivery");
  assert.equal(preview.data.body, prBody() + RISK("a.txt"));
  assert.equal(preview.data.head, BRANCH);
  assert.equal(preview.data.base, "main");
  assert.deepEqual(c.mem.pulls, [], "nothing opened by a preview");

  // risk.tier2 changed during the task: the task is still held to its own at the start, and the user's OK covers the change.
  c.config("risk.tier2", "docs/**");

  const changed = c.pr({ title: "feat(forge): delivery" });

  assert.match(changed.data.body, /\*\*Tier 2\*\*/);
  assert.deepEqual(changed.data.tier2Changed, { atStart: ["**"], now: ["docs/**"] });
  assert.notEqual(changed.data.hash, preview.data.hash);
  c.config("risk.tier2", "**");

  const opened = c.pr({ title: "feat(forge): delivery", approve: preview.data.hash });

  assert.equal(opened.code, 0, JSON.stringify(opened));
  assert.equal(opened.data.task.state, "in_review");
  assert.equal(opened.data.task.pr, "100");
  assert.equal(c.mem.pulls.length, 1);
  assert.deepEqual((({ title, body, head, base, draft, assignee }) => ({ title, body, head, base, draft, assignee }))(c.mem.pulls[0]!), {
    title: "feat(forge): delivery",
    body: prBody() + RISK("a.txt"),
    head: BRANCH,
    base: "main",
    draft: false,
    assignee: "jroe",
  });
  assert.match(c.events(), /"event":"pr-opened"/);
  assert.equal(c.pr({ title: "feat(forge): delivery" }).data.created, false, "opened once");
  assert.equal(c.mem.pulls.length, 1);
});

test("a description changed after its preview opens nothing", (t) => {
  const c = cycle(t);

  c.ready();

  const { hash } = c.pr().data;
  const r = c.pr({ body: prBody() + "\nOne more line.\n", approve: hash });

  assert.equal(r.code, 3);
  assert.deepEqual(c.mem.pulls, []);
  assert.equal(c.state().state, "delivering");
});

test("a pull request out of lathe's shape is refused before any preview, naming what is missing", (t) => {
  const c = cycle(t);

  c.ready();

  const r = c.pr({ title: "Delivery for lathe", body: "## Problem\nThe need.\n\nGenerated with [Claude Code](https://claude.com)\n" });

  assert.equal(r.code, 3);
  assert.equal(r.data.hash, undefined);
  assert.equal(r.data.problems.length, 6, "the title, three sections, Closes #6 and the attribution");
});

test("a pull request needs its branch pushed first", (t) => {
  const c = cycle(t);

  c.built();
  c.judge();
  c.review("code");
  c.review("security");

  const r = c.pr();

  assert.equal(r.code, 3);
  assert.equal(r.data, undefined);
  assert.match(r.hint ?? "", /lth work push/);
});

test("a pull request preview says so loudly when the scanner itself failed", (t) => {
  const c = cycle(t);
  const bin = join(c.home, "bin");

  c.ready();
  mkdirSync(bin);
  writeFileSync(join(bin, "gitleaks"), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;

  const r = c.pr();

  assert.equal(r.code, 3);
  assert.ok(r.data.hash);
  assert.match(r.data.warning, /the scanner failed/);
});

test("an open pull request lth did not open becomes the task's under the same gates, and the task moves to in review", (t) => {
  const c = cycle(t);

  c.built();
  c.push();
  byHand(c);

  const refused = c.pr();

  assert.equal(refused.code, 3);
  assert.match(refused.error ?? "", /the review does not allow it yet/);
  assert.notEqual(c.state().state, "in_review");

  c.review("code");
  c.review("security");
  c.judge();

  const r = c.pr();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.created, false);
  assert.equal(r.data.task.state, "in_review");
  assert.equal(r.data.task.pr, "55");
  assert.equal(c.mem.pulls.length, 1);
  assert.match(c.events(), /pr-adopted/);
});

test("a pull request opened by hand with a criterion the judge could not verify is adopted only with the approved hash", (t) => {
  const c = cycle(t);

  c.built();
  c.judge({ FAKE_JUDGE_VERDICT: "unverifiable" });
  c.review("code");
  c.review("security");
  c.push();
  byHand(c);

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.deepEqual(
    preview.data.unverifiable.map((x: { n: number }) => x.n),
    [1],
  );
  assert.notEqual(c.state().state, "in_review");
  assert.equal(c.pr({ approve: "0".repeat(64) }).code, 3);
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
  assert.equal(c.state().state, "in_review");
});

test("after a CI fix, the open pull request goes back to review only once both lenses and then the judge ran on the new commit", (t) => {
  const c = ciFix(t);

  assert.match(c.pr().error ?? "", /the review does not allow it yet/);
  c.review("code");
  c.review("security");
  assert.match(c.pr().error ?? "", /the judge does not allow it yet/);
  c.judge();

  // Nothing new for the user since the pull request opened: taken as it is.
  const r = c.pr();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.created, false);
  assert.equal(c.state().state, "in_review");
});

test("a decision the review raised after the pull request opened is shown in a preview and needs the approved hash", (t) => {
  const c = ciFix(t);
  const decision = {
    title: "who may read it",
    severity: "P2",
    kind: "decision",
    quote: { path: "a.txt", line: 1, text: "hello world" },
    confirm: "read a.txt",
    scenario: "a reader expects a greeting to the user",
  };

  c.judge();
  c.review("code");
  c.review("security", [decision]);

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.deepEqual(
    preview.data.decisions.map((d: { title: string }) => d.title),
    ["who may read it"],
  );
  assert.equal(preview.data.pr, "100");
  assert.notEqual(c.state().state, "in_review", "not in review before the user's OK");
  assert.equal(c.mem.pulls.length, 1, "nothing opened");

  const adopted = c.pr({ approve: preview.data.hash });

  assert.equal(adopted.code, 0, JSON.stringify(adopted));
  assert.equal(c.state().state, "in_review");

  // Answered once: the same decision after another fix is not asked again.
  c.move("6", "building");
  c.commit("c.txt", "c\n", "fix(forge): another check");
  c.move("6", "built");
  c.push();
  c.judge();
  c.review("code");
  c.review("security");
  assert.equal(c.pr().code, 0);
});

test("answers given on an earlier pull request do not count for a new one opened by hand", (t) => {
  const c = cycle(t);
  const decision = {
    title: "who may read it",
    severity: "P2",
    kind: "decision",
    quote: { path: "a.txt", line: 1, text: "hello world" },
    confirm: "read a.txt",
    scenario: "a reader expects a greeting to the user",
  };

  c.built();
  c.judge();
  c.review("code");
  c.review("security", [decision]);
  c.push();

  const opened = c.pr();

  assert.equal(c.pr({ approve: opened.data.hash }).code, 0, "the decision answered on #100");

  // #100 closed, back to built, and a new pull request opened by hand on the same branch.
  c.mem.pulls[0]!.state = "closed";
  c.move("6", "building", "built");
  byHand(c);

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.deepEqual(
    preview.data.decisions.map((d: { title: string }) => d.title),
    ["who may read it"],
  );
});

test("a task in review with a new commit is not taken back without both lenses and the judge", (t) => {
  const c = inReview(t);

  c.commit("b.txt", "b\n", "fix(forge): pushed while in review");
  c.push();

  const r = c.pr();

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.match(r.error ?? "", /the review does not allow it yet/);
  assert.match(r.hint ?? "", /lth work move 6 building/);
});

test("a task moved to in review by hand still shows a decision raised after its pull request opened", (t) => {
  const c = ciFix(t);

  c.judge();
  c.review("code");
  c.review("security", [
    {
      title: "who may read it",
      severity: "P2",
      kind: "decision",
      quote: { path: "a.txt", line: 1, text: "hello world" },
      confirm: "read a.txt",
      scenario: "a reader expects a greeting to the user",
    },
  ]);
  c.move("6", "in_review");

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.deepEqual(
    preview.data.decisions.map((d: { title: string }) => d.title),
    ["who may read it"],
  );
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
});

test("a task in review is gated on what the pull request carries, not on a commit undone locally", (t) => {
  const c = inReview(t);

  c.commit("b.txt", "b\n", "fix(forge): pushed while in review");
  c.push();
  git(c.repo, c.env, "reset", "-q", "--hard", "HEAD~1");

  const r = c.pr();

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.match(r.error ?? "", /on the remote is not this commit/);
});

test("an open pull request that carries another commit than the one judged is not adopted", (t) => {
  const c = cycle(t);

  c.ready();
  byHand(c);
  c.mem.pulls[0]!.headSha = "a".repeat(40);

  const r = c.pr();

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.match(r.error ?? "", /carries aaaaaaa, not this commit/);
  assert.notEqual(c.state().state, "in_review");
});

test("a task in review whose pull request was closed is told the moves back to built", (t) => {
  const c = inReview(t);

  c.mem.pulls[0]!.state = "closed";

  const r = c.pr();

  assert.equal(r.code, 3);
  assert.equal(c.mem.pulls.length, 1);
  assert.match(r.hint ?? "", /lth work move 6 building, then lth work move 6 built/);
});

test("a stacked task's pull request targets its parent's branch and starts with the parent's pull request", (t) => {
  const c = inReview(t);
  const preview = stackedPreview(c)();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.equal(preview.data.base, BRANCH);
  assert.ok(preview.data.body.startsWith("Stacked on #100: merge it first.\n\n"));
});

test("a stacked task whose parent merged targets where the parent went, with no stacked line", (t) => {
  const c = inReview(t);
  const preview = stackedPreview(c, () => c.merge());

  const r = preview();

  assert.equal(r.data.base, "main");
  assert.equal(r.data.body, prBody("7") + RISK("a.txt", "c.txt"), "against main, the parent's change shows too");

  // As if the parent's own pull request had been retargeted when its parent merged; the forge knows trunk.
  c.merge("trunk");
  c.mem.bases.trunk = c.mem.forgeBase.of!("main")!;

  assert.equal(preview().data.base, "trunk");
});

test("the shape check names each missing part: a reference to another issue does not count, and the title is at most 100 characters", () => {
  assert.deepEqual(shapeProblems("feat(x): y", prBody(), "Closes #6"), []);
  assert.equal(shapeProblems("feat(x): y", prBody(), "Closes #7").length, 1);
  assert.equal(shapeProblems("feat: x", prBody("12"), "Closes #1").length, 1);
  assert.equal(shapeProblems("feat: " + "x".repeat(120), prBody(), "Closes #6").length, 1);
  assert.equal(shapeProblems("feat(forge): " + "a".repeat(100), prBody(), "Closes #6").length, 1);
  assert.deepEqual(shapeProblems("feat(forge): " + "a".repeat(80), prBody(), "Closes #6"), []);
});

test("with the repo's own title pattern the title need not be Conventional Commits, but still fits in 100 characters", () => {
  assert.deepEqual(shapeProblems("[CC] Paste images - PD-7", prBody(), "Closes #6", undefined, false), []);
  assert.equal(shapeProblems(`[CC] ${"a".repeat(100)} - PD-7`, prBody(), "Closes #6", undefined, false).length, 1);
});
