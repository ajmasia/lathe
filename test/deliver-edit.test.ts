import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { prBody } from "./harness.ts";
import { BRANCH, RISK, byHand, inReview, stackedOpen } from "./harness-deliver.ts";
import { LthError } from "../src/output.ts";

const later = () => prBody().replace("What changed.", "What changed after the rebase.");

test("lth pr edit previews the exact new title and description, and changes the open pull request only with the approved hash", (t) => {
  const c = inReview(t);
  const before = structuredClone(c.mem.pulls[0]!);
  const change = { title: "feat(forge): delivery, later", body: later() };
  const preview = c.edit(change);

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.equal(preview.data.title, change.title);
  assert.equal(preview.data.body, later() + RISK("a.txt"));
  assert.deepEqual(c.mem.pulls, [before], "a preview changes nothing");

  assert.equal(c.edit({ ...change, approve: "0".repeat(64) }).code, 3);
  assert.equal(c.edit({ ...change, title: "feat(forge): another", approve: preview.data.hash }).code, 3);
  assert.deepEqual(c.mem.pulls, [before], "only what was approved");

  const edited = c.edit({ ...change, approve: preview.data.hash });

  assert.equal(edited.code, 0, JSON.stringify(edited));
  assert.equal(edited.data.edited, true);
  assert.deepEqual(c.mem.pulls, [{ ...before, title: preview.data.title, body: preview.data.body }]);
  assert.equal(c.state().state, "in_review");
  assert.match(c.events(), /"event":"pr-edited"/);

  const again = c.edit(change);

  assert.equal(again.code, 0, "the pull request already says so");
  assert.equal(again.data.edited, false);
});

test("what is not given stays as the forge has it, with the Risk section made again; a text changed there meanwhile voids the approval", (t) => {
  const c = inReview(t);
  const pull = c.mem.pulls[0]!;

  // A later commit, not judged yet: only the text is edited, so no gate holds it.
  c.commit("b.txt", "b\n");
  assert.equal(c.push().code, 0);

  const title = c.edit({ title: "feat(forge): only the title" });

  assert.equal(title.data.body, prBody() + RISK("a.txt", "b.txt"));
  assert.equal(c.edit({ body: later() }).data.title, pull.title);

  pull.body = pull.body.replace("The need.", "Changed on the forge.");
  assert.equal(c.edit({ title: "feat(forge): only the title", approve: title.data.hash }).code, 3);
  assert.notEqual(pull.title, "feat(forge): only the title");
  assert.match(c.edit({ title: "feat(forge): only the title" }).data.body, /Changed on the forge\./);

  // Both parts given: what the edit would overwrite is still part of what was approved.
  const both = { title: "feat(forge): both", body: later() };
  const { hash } = c.edit(both).data;

  pull.body += "\nAdded on the forge.\n";
  assert.equal(c.edit({ ...both, approve: hash }).code, 3);
  assert.match(pull.body, /Added on the forge/);

  assert.equal(c.edit().code, 1, "nothing given");
});

test("a finding in the new title or description stops the edit before its preview, never repeating the value", (t) => {
  const c = inReview(t);
  const before = structuredClone(c.mem.pulls);

  for (const change of [{ body: `${prBody()}\nSee ${c.home}/notes.md\n` }, { title: `feat(x): ${c.home}/notes.md` }]) {
    const r = c.edit(change);

    assert.equal(r.code, 3);
    assert.equal(r.data, undefined);
    assert.match(r.error ?? "", /a home path in the (title|description)/);
    assert.ok(!JSON.stringify(r).includes(`${c.home}/notes.md`));
  }

  assert.deepEqual(c.mem.pulls, before);
});

test("an edit follows the pull request shape in what it gives, not in what it keeps", (t) => {
  const c = inReview(t);

  assert.equal(c.edit({ title: "Delivery", body: "## Problem\nx\n" }).data.problems.length, 5);

  c.mem.pulls[0]!.body = "Opened by hand.";
  assert.ok(c.edit({ title: "feat(forge): y" }).data.hash);
});

test("a merged or closed pull request is not edited, even with an approved hash, nor is a branch without one", (t) => {
  const c = inReview(t);
  const pull = c.mem.pulls[0]!;
  const { hash } = c.edit({ title: "feat(forge): y" }).data;

  for (const state of ["merged", "closed"] as const) {
    pull.state = state;

    const r = c.edit({ title: "feat(forge): y", approve: hash });

    assert.equal(r.code, 3);
    assert.match(r.error ?? "", new RegExp(`is ${state}`));
    assert.notEqual(pull.title, "feat(forge): y");
  }

  c.mem.pulls.length = 0;
  assert.match(c.edit({ title: "feat(forge): y" }).hint ?? "", /lth pr create/);
});

test("a stacked pull request keeps its line while the parent's is open, once, and loses it after the parent merged", (t) => {
  const c = stackedOpen(t);
  const line = "Stacked on #100: merge it first.\n\n";
  const body = prBody("7").replace("What changed.", "More.");

  c.mem.pulls[0]!.state = "open";
  assert.ok(c.edit({ issue: "7", body }).data.body.startsWith(line + "## Problem"));
  assert.ok(c.edit({ issue: "7", body: line + body }).data.body.startsWith(line + "## Problem"));

  c.mem.pulls[0]!.state = "merged";
  assert.ok(c.edit({ issue: "7", body: line + body }).data.body.startsWith("## Problem"));
});

test("a forge that does not give the text needs both parts, and one that cannot edit refuses with the task's log unchanged", (t) => {
  const c = inReview(t);

  c.mem.hub.pullRequestText = () => undefined;
  assert.equal(c.edit({ title: "feat(forge): y" }).data, undefined);
  assert.equal(c.pr().data.textDiffers, undefined);
  assert.ok(c.pr().data.textNotCompared);

  const change = { title: "feat(forge): y", body: later() };
  const { hash } = c.edit(change).data;

  c.mem.hub.editPullRequest = () => {
    throw new LthError("unknown operation pr.edit", "implement it");
  };

  assert.equal(c.edit({ ...change, approve: hash }).code, 1);
  assert.doesNotMatch(c.events(), /pr-edited/);
});

test("lth pr create on an open pull request names a title or description that differs from the forge's, and changes neither", (t) => {
  const c = inReview(t);
  const before = structuredClone(c.mem.pulls[0]!);

  assert.equal(c.pr().data.textDiffers, undefined);

  const body = c.pr({ body: later() });

  assert.equal(body.code, 0, JSON.stringify(body));
  assert.deepEqual(body.data.textDiffers.parts, ["description"]);
  assert.match(body.data.textDiffers.edit, /^lth pr edit '6' --body-file /);
  assert.deepEqual(c.pr({ title: "feat(forge): y", body: later() }).data.textDiffers.parts, ["title", "description"]);
  assert.deepEqual(c.mem.pulls, [before]);

  // Only lth's Risk part is out of date, and the forge's editor saved CRLF: the author's text is the same.
  c.mem.pulls[0]!.body = (prBody() + RISK("old.txt")).replaceAll("\n", "\r\n");
  assert.equal(c.pr().data.textDiffers, undefined);
});

test("lth pr create names the difference in an adoption's preview too, and a description file since gone does not stop it", (t) => {
  const c = inReview(t);

  c.mem.pulls.length = 0;
  c.move("6", "building", "built");
  c.judge({ FAKE_JUDGE_VERDICT: "unverifiable" });
  byHand(c);

  const file = join(c.home, "gone.md");

  assert.equal(c.mem.pulls[0]!.head, BRANCH);

  const preview = c.pr({ body: later(), file });

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.ok(preview.data.hash);
  assert.deepEqual(preview.data.textDiffers.parts, ["title", "description"]);

  rmSync(file);

  const adopted = c.pr({ file, approve: preview.data.hash });

  assert.equal(adopted.code, 0, JSON.stringify(adopted));
  assert.ok(adopted.data.textNotCompared);
});
