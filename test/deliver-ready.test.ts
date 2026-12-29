import { test } from "node:test";
import assert from "node:assert/strict";
import { cycle } from "./harness.ts";
import { inReview } from "./harness-deliver.ts";

test("pr.draft has the preview propose a draft; a draft asks nobody, and lth pr ready turns it ready with its approved reviewers", (t) => {
  const c = cycle(t);

  c.config("pr.reviewers", "ana");
  c.ready();
  assert.equal(c.pr().data.draftProposed, false, "false when unset");
  c.config("pr.draft", "true");

  const plain = c.pr();

  assert.equal(plain.data.draftProposed, true);
  assert.equal(plain.data.draft, false, "only a proposal: --draft opens one");
  assert.equal(c.pr({ draft: true, reviewers: ["ana"] }).data?.hash, undefined, "a draft takes no reviewer");

  const draft = c.pr({ draft: true });

  assert.equal(draft.data.proposedReviewers, undefined);
  assert.equal(c.pr({ draft: true, approve: draft.data.hash }).code, 0);
  assert.equal(c.mem.pulls[0]!.draft, true);
  assert.deepEqual(c.mem.reviews.asked, {});

  const bare = c.markReady();

  assert.equal(bare.code, 3);
  assert.match(bare.error ?? "", /GitHub itself asks the CODEOWNERS/);
  assert.deepEqual(bare.data.proposedReviewers, [{ reviewer: "ana", from: ["pr.reviewers"] }]);

  const preview = c.markReady({ reviewers: ["ana"] });

  assert.deepEqual([preview.data.draft, preview.data.reviewers], [true, ["ana"]]);
  assert.equal(c.markReady({ reviewers: ["ana"], approve: bare.data.hash }).code, 3, "approved without her");
  assert.equal(c.mem.pulls[0]!.draft, true, "nothing changed before the approved hash");

  const done = c.markReady({ reviewers: ["ana"], approve: preview.data.hash });

  assert.equal(done.code, 0, JSON.stringify(done));
  assert.equal(done.data.readied, true);
  assert.equal(c.mem.pulls[0]!.draft, false);
  assert.deepEqual(c.mem.reviews.asked, { "100": ["ana"] });
  assert.match(c.events(), /"event":"pr-ready"/);

  // Ready already: nothing to do, unless it is to ask someone the first time left out.
  assert.equal(c.markReady().data, undefined);

  const more = c.markReady({ reviewers: ["bob"] });

  assert.equal(more.data.draft, false);
  assert.equal(c.markReady({ reviewers: ["bob"], approve: more.data.hash }).data.readied, false);
  assert.deepEqual(c.mem.reviews.asked, { "100": ["ana", "bob"] });
});

test("a commit pushed after the preview, or a task back in building, makes nothing ready", (t) => {
  const c = inReview(t);

  c.mem.pulls[0]!.draft = true;

  const { hash } = c.markReady().data;

  c.mem.pulls[0]!.headSha = c.head().replace(/^./, (d) => (d === "0" ? "1" : "0"));
  assert.equal(c.markReady({ approve: hash }).code, 3);
  assert.equal(c.mem.pulls[0]!.draft, true);

  c.mem.pulls[0]!.headSha = c.head();
  c.move("6", "building");
  assert.equal(c.markReady({ approve: hash }).code, 3);
  assert.equal(c.mem.pulls[0]!.draft, true);

  c.merge();
  assert.equal(c.markReady().code, 3);
});

test("a draft carrying a commit the review and the judge did not pass on is not even previewed", (t) => {
  const c = inReview(t);

  c.mem.pulls[0]!.draft = true;
  assert.ok(c.markReady().data.hash);

  // Pushed around lth: the task stays in review.
  c.commit("b.txt", "b\n");
  c.push();

  const unseen = c.markReady({ reviewers: ["ana"] });

  assert.equal(unseen.code, 3);
  assert.equal(unseen.data?.hash, undefined);

  // Reviewed but not judged is not enough either.
  c.move("6", "building", "built");
  c.review("code");
  c.review("security");
  c.move("6", "delivering", "in_review");
  assert.equal(c.state().state, "in_review");
  assert.equal(c.markReady().data?.hash, undefined);
  c.move("6", "building", "built");
  c.judge();
  c.move("6", "delivering", "in_review");
  assert.ok(c.markReady().data?.hash);
});

test("a pull request whose base was changed on the forge is not made ready, before or after its preview (#248)", (t) => {
  const c = inReview(t);
  const pull = c.mem.pulls[0]!;

  pull.draft = true;

  const { hash } = c.markReady({ reviewers: ["ana"] }).data;

  pull.base = "release";

  for (const approve of [undefined, hash]) {
    const refused = c.markReady({ reviewers: ["ana"], approve });

    assert.equal(refused.code, 3);
    assert.equal(refused.data?.hash, undefined);
    // Both bases are what the user needs to act.
    assert.match(refused.error ?? "", /release.*main/);
  }

  assert.equal(pull.draft, true);
  assert.equal(pull.base, "release", "lathe never changes the base itself");
  assert.deepEqual(c.mem.reviews.asked, {});

  pull.base = "main";
  assert.equal(c.markReady({ reviewers: ["ana"], approve: hash }).code, 0);
});
