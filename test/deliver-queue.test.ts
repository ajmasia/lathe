import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { call, cycle } from "./harness.ts";
import { claude } from "../src/agent/claude.ts";
import { acceptDecisions, answeredQueued, openQueued } from "../src/decisions.ts";
import { sendTo } from "../src/orchestrate-send.ts";
import { QUEUED, ciFix, inReview } from "./harness-deliver.ts";

test("the pull request's preview names the task's queued decisions, and its OK marks them answered", (t) => {
  const c = cycle(t);

  c.ready();
  appendFileSync(join(c.dir(), "work.md"), QUEUED);

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.deepEqual(
    preview.data.queued.map((q: { doubt: string; proposal: string }) => [q.doubt, q.proposal]),
    [["Name the flag --all or --every?", "--all, as git does"]],
  );
  assert.match(preview.error!, /queued decisions/);

  // The hash covers them: one queued after the preview needs a new one.
  appendFileSync(join(c.dir(), "work.md"), "- [queue] Sort by date? — Proposal: yes\n");
  assert.equal(c.pr({ approve: preview.data.hash }).code, 3, "a decision queued after the preview opens nothing");
  assert.deepEqual(c.mem.pulls, []);

  const again = c.pr();

  assert.equal(again.data.queued.length, 2);
  assert.equal(c.pr({ approve: again.data.hash }).code, 0);

  const work = readFileSync(join(c.dir(), "work.md"), "utf8");

  assert.doesNotMatch(work, /\[queue\]/);
  assert.match(work, /- \[answered\] Name the flag --all or --every\? — Proposal: --all, as git does — Answer: /);
  assert.match(c.events(), /"queued":\["[0-9a-f]+","[0-9a-f]+"\]/);
});

test("a task with a queued decision unanswered cannot be closed, and the refusal names it", (t) => {
  const c = inReview(t);

  c.merge();
  appendFileSync(join(c.dir(), "work.md"), QUEUED);

  const refused = c.close();

  assert.equal(refused.code, 3, JSON.stringify(refused));
  assert.equal(refused.data.queued[0].doubt, "Name the flag --all or --every?", "the task's text, as data");
  assert.doesNotMatch(refused.error!, /Name the flag/, "never in lathe's own words");
  assert.match(refused.error!, new RegExp(refused.data.queued[0].id));
  assert.deepEqual(c.mem.closed, [], "nothing closed");
  assert.equal(c.state().state, "in_review");

  const moved = c.move("6", "done");

  assert.equal(moved.code, 3, "nor moved to done by hand");
  assert.equal(moved.data.queued[0].doubt, "Name the flag --all or --every?");
  assert.equal(c.state().state, "in_review");

  // Only lathe marks it answered: the session's own [answered] still leaves it open.
  writeFileSync(join(c.dir(), "work.md"), readFileSync(join(c.dir(), "work.md"), "utf8").replace("[queue]", "[answered]"));
  assert.equal(c.close().code, 3, "the work file's text is not the user's answer");

  // The user's acceptance, recorded by lathe alone, is.
  const id = refused.data.queued[0].id;

  assert.match(refused.hint!, /lth decisions --accept 6 <id>/, "the refusal says how to accept");
  assert.equal(call(() => acceptDecisions(c.repo, "6", [id])).code, 0);
  assert.equal(c.close().code, 0);
});

test("a queued line changed to [answered] by the session is still named in the pull request's preview", (t) => {
  const c = cycle(t);

  c.ready();
  appendFileSync(join(c.dir(), "work.md"), QUEUED);
  c.move("6", "built");
  writeFileSync(join(c.dir(), "work.md"), readFileSync(join(c.dir(), "work.md"), "utf8").replace("[queue]", "[answered]"));

  const preview = c.pr();

  assert.equal(preview.code, 3);
  assert.equal(preview.data.queued[0].doubt, "Name the flag --all or --every?");
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
  assert.match(c.events(), /"event":"queued-answered","ids":\["[0-9a-f]+"\],"by":"preview"/);
});

test("a decision queued after the pull request opened is shown before it goes back to review, and its OK answers it", (t) => {
  const c = ciFix(t);

  appendFileSync(join(c.dir(), "work.md"), QUEUED);
  c.judge();
  c.review("code");
  c.review("security");

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.equal(preview.data.queued[0].proposal, "--all, as git does");
  assert.notEqual(c.state().state, "in_review");
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
  assert.equal(c.state().state, "in_review");
  assert.match(readFileSync(join(c.dir(), "work.md"), "utf8"), /\[answered\] Name the flag/);
});

test("a different answer to a queued decision once the branch is pushed takes the task from delivering back to building", (t) => {
  const c = cycle(t);

  c.ready();
  appendFileSync(join(c.dir(), "work.md"), QUEUED);
  assert.equal(c.state().state, "delivering");

  const [q] = c.pr().data.queued;
  const file = join(c.home, "answer.md");

  writeFileSync(file, "Call it --every.\n");

  const sent = call(() => sendTo(() => c.mem.hub, claude, c.repo, "6", { file, ci: false, queued: [q.id] }));

  assert.equal(sent.code, 0, JSON.stringify(sent));
  assert.equal(c.state().state, "building");
  assert.equal(c.move("6", "built").code, 0, "and on to built once changed");
});

test("the pull request's preview lists the queued decisions answered outside it too, each with how and when", (t) => {
  const c = cycle(t);

  c.ready();
  appendFileSync(join(c.dir(), "work.md"), QUEUED);

  const [q] = c.pr().data.queued;

  assert.equal(call(() => acceptDecisions(c.repo, "6", [q.id])).code, 0);

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.equal(preview.data.queued, undefined, "none open");
  assert.deepEqual(
    preview.data.answered.map((a: { id: string; doubt: string; by: string }) => [a.id, a.doubt, a.by]),
    [[q.id, "Name the flag --all or --every?", "accept"]],
  );
  assert.match(preview.data.answered[0].at, /^\d{4}-\d\d-\d\dT/);
  assert.match(preview.error!, /already answered/);
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
});

test("a queued decision answered outside the preview after the pull request opened is shown before it goes back to review", (t) => {
  const c = ciFix(t);

  appendFileSync(join(c.dir(), "work.md"), QUEUED);

  const [q] = openQueued(c.dir());

  assert.equal(call(() => acceptDecisions(c.repo, "6", [q!.id])).code, 0);
  c.judge();
  c.review("code");
  c.review("security");

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.equal(preview.data.answered[0].by, "accept");
  assert.notEqual(c.state().state, "in_review");
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
  assert.equal(c.state().state, "in_review");

  // Shown once: after another fix, it is not asked again.
  c.move("6", "building");
  c.commit("c.txt", "c\n", "fix(forge): another check");
  c.move("6", "built");
  c.push();
  c.judge();
  c.review("code");
  c.review("security");
  assert.equal(c.pr().code, 0);
});

test("once the pull request is merged, a different answer to a queued decision is refused and a follow-up issue proposed", (t) => {
  const c = inReview(t);

  c.merge();
  appendFileSync(join(c.dir(), "work.md"), QUEUED);

  const refused = c.close();

  assert.equal(refused.code, 3);
  assert.match(refused.hint!, /merged.*lth issue create.*lth decisions --accept 6 <id>/s, "close proposes the follow-up too");

  const [q] = openQueued(c.dir());
  const file = join(c.home, "answer.md");

  writeFileSync(file, "Keep the old output.\n");

  const sent = call(() => sendTo(() => c.mem.hub, claude, c.repo, "6", { file, ci: false, queued: [q!.id] }));

  assert.equal(sent.code, 3, JSON.stringify(sent));
  assert.match(sent.error!, /merged/);
  assert.match(sent.hint!, /lth issue create.*lth decisions --accept 6 /s);
  assert.equal(openQueued(c.dir()).length, 1, "nothing recorded");
  assert.equal(c.state().state, "in_review", "what was merged stays as it is");
});

test("a different answer reaches the reviewer whole, every line of it, and the work file's line holds its first (#186)", (t) => {
  const c = cycle(t);

  c.ready();
  appendFileSync(join(c.dir(), "work.md"), QUEUED);

  const [q] = c.pr().data.queued;
  const file = join(c.home, "answer.md");

  writeFileSync(file, "Call it --every.\nAnd keep --all as an alias.\n");
  assert.equal(call(() => sendTo(() => c.mem.hub, claude, c.repo, "6", { file, ci: false, queued: [q.id] })).code, 0);

  const [answered] = answeredQueued(c.dir());

  assert.match(answered!.answer!, /Call it --every\.\nAnd keep --all as an alias\./);
  assert.match(readFileSync(join(c.dir(), "work.md"), "utf8"), /Answer: the user's, sent with lth work send: Call it --every\. …/);
});
