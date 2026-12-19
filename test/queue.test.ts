import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acceptDecisions, answerQueued, decisionsOf, listDecisions, openQueued, queuedRefusal } from "../src/decisions.ts";
import { done } from "../src/output.ts";
import { startTask } from "../src/work.ts";
import { call, cycle, issueOf, REPO_ID } from "./harness.ts";
import { tempDir } from "./helpers.ts";

const work = (...lines: string[]) =>
  `# 6\n\n## Decisions\n\n${lines.join("\n")}\n\n## Summary\n\n- [queue] not a decision — Proposal: no\n`;

test("a queued decision with its proposal does not block; a blocking one, or one queued without a proposal, does", () => {
  const d = decisionsOf(
    work(
      "- [blocking] Ship to everyone or to the team first?",
      "- [queue] Name the flag --all or --every? — Proposal: --all, as git does",
      "- [queue] Keep the old output?",
      "- [queue] Sort by date? — Proposal:",
      "- [answered] Drop the cache? — Answer: yes",
    ),
  );

  assert.deepEqual(d.blocking, [
    "[blocking] Ship to everyone or to the team first?",
    "[queue] Keep the old output?",
    "[queue] Sort by date? — Proposal:",
  ]);
  assert.equal(d.queued.length, 1, "only the queued line with a proposal, and only in Decisions");
  assert.equal(d.queued[0]!.doubt, "Name the flag --all or --every?");
  assert.equal(d.queued[0]!.proposal, "--all, as git does");
});

test("a doubt that itself says proposal: is split at the line's last Proposal:", () => {
  const [q] = decisionsOf(work("- [queue] Should the API take a proposal: field? — Proposal: no")).queued;

  assert.equal(q!.doubt, "Should the API take a proposal: field?");
  assert.equal(q!.proposal, "no");
});

test("a proposal that itself says Proposal: is split at the first separator, and a line without one at its last Proposal:", () => {
  const [q] = decisionsOf(work("- [queue] Name the new field? — Proposal: call it Proposal: draft")).queued;

  assert.equal(q!.doubt, "Name the new field?");
  assert.equal(q!.proposal, "call it Proposal: draft");

  const [bare] = decisionsOf(work("- [queue] Take a proposal: field? Proposal: no")).queued;

  assert.deepEqual([bare!.doubt, bare!.proposal], ["Take a proposal: field?", "no"]);
});

test("a doubt that names a --proposal: flag is not split there: the separator is a lone dash with spaces and Proposal:", () => {
  const [q] = decisionsOf(work("- [queue] Rename the --proposal: flag? — Proposal: keep it")).queued;

  assert.deepEqual([q!.doubt, q!.proposal], ["Rename the --proposal: flag?", "keep it"]);
});

test("a [queue] line with no proposal whose doubt says proposal: blocks", () => {
  const d = decisionsOf(work("- [queue] Should the API take a proposal: field?", "- [queue] Rename --Proposal: too?"));

  assert.equal(d.queued.length, 0);
  assert.equal(d.blocking.length, 2);
});

test("a queued doubt that mentions [blocking] stays queued", () => {
  const d = decisionsOf(work("- [queue] Should old lines keep their [blocking] tag? — Proposal: yes"));

  assert.deepEqual(d.blocking, []);
  assert.equal(d.queued[0]!.doubt, "Should old lines keep their [blocking] tag?");
});

test("a [queue] line out of shape blocks: numbered, bold or with the tag later in the line", () => {
  const lines = [
    "1. [queue] Ship to everyone? — Proposal: team first",
    "- **[queue]** Ship? — Proposal: yes",
    "- Ship? [queue] — Proposal: yes",
  ];
  const d = decisionsOf(work(...lines));

  assert.equal(d.queued.length, 0);
  assert.equal(d.blocking.length, 3);
});

test("an answered line never blocks, whatever its doubt or answer says", () => {
  const d = decisionsOf(work("- [answered] Should old lines keep their [blocking] tag? — Proposal: yes — Answer: [blocking] stays"));

  assert.deepEqual(d, { blocking: [], queued: [] });
});

test("a queued decision in a work file with CRLF line endings is answered too", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "work.md");
  const text = work("- [queue] Name the flag? — Proposal: --all").replaceAll("\n", "\r\n");

  writeFileSync(file, text);

  const [q] = decisionsOf(text).queued;

  answerQueued(dir, [q!.id], "accepted", "preview");
  assert.match(readFileSync(file, "utf8"), /- \[answered\] Name the flag\? — Proposal: --all — Answer: accepted\r\n/);
});

test("answering a queued decision marks it answered with the answer, and leaves the rest of the work file", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "work.md");
  const text = work("- [queue] Name the flag? — Proposal: --all", "- [queue] Sort by date? — Proposal: yes");

  writeFileSync(file, text);

  const [first, second] = decisionsOf(text).queued;

  answerQueued(dir, [first!.id], "the proposal, accepted in the preview", "preview");

  assert.deepEqual(
    openQueued(dir).map((q) => q.id),
    [second!.id],
    "lathe's record answers it",
  );

  const after = readFileSync(file, "utf8");

  assert.match(after, /- \[answered\] Name the flag\? — Proposal: --all — Answer: the proposal, accepted in the preview\n/);
  assert.deepEqual(
    decisionsOf(after).queued.map((q) => q.id),
    [second!.id],
  );
  assert.match(after, /## Summary\n\n- \[queue\] not a decision/, "outside Decisions nothing changes");
});

test("lth decisions lists the queued decisions of every task not done, each with its task and proposal", (t) => {
  const c = cycle(t, [
    issueOf(),
    { ...issueOf(), id: "7", title: "Second", url: "https://github.com/owner/repo/issues/7" },
    { ...issueOf(), id: "8", title: "Third", url: "https://github.com/owner/repo/issues/8" },
  ]);

  for (const n of ["6", "7", "8"]) {
    assert.equal(call(() => startTask(c.mem.hub, n, c.repo, undefined, true, true)).code, 0);
    c.criteria(n);
  }

  writeFileSync(join(c.dir("6"), "work.md"), work("- [queue] Name the flag? — Proposal: --all", "- [blocking] Ship it?"));
  writeFileSync(join(c.dir("7"), "work.md"), work("- [queue] Sort by date? — Proposal: yes", "- [answered] Drop it? — Answer: no"));
  c.move("8", "aligned", "building", "built", "delivering", "in_review", "done");
  writeFileSync(join(c.dir("8"), "work.md"), work("- [queue] Keep the cache? — Proposal: keep it"));

  const r = call(() => done(listDecisions(REPO_ID)));

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(
    r.data.decisions.map((d: { issue: string; title: string; doubt: string; proposal: string }) => [d.issue, d.title, d.doubt, d.proposal]),
    [
      ["6", "GitHub on the contract", "Name the flag?", "--all"],
      ["7", "Second", "Sort by date?", "yes"],
    ],
  );
});

test("lth decisions --accept records the acceptance alone: nothing reaches the task's session, and its own session cannot", (t) => {
  const c = cycle(t);

  assert.equal(call(() => startTask(c.mem.hub, "6", c.repo, undefined, true)).code, 0);
  c.criteria("6");
  c.move("6", "aligned", "building");
  writeFileSync(join(c.dir(), "work.md"), work("- [queue] Name the flag? — Proposal: --all", "- [queue] Sort by date? — Proposal: yes"));

  const [first, second] = openQueued(c.dir());
  const accept = (cwd: string, ...ids: string[]) => call(() => acceptDecisions(cwd, "6", ids));

  assert.equal(accept(c.repo, "0000").code, 3, "an id the task has not queued");
  assert.match(accept(c.state().worktree, first!.id).error!, /orchestrating session/, "never from the task's own session");
  assert.equal(openQueued(c.dir()).length, 2, "nothing recorded by a refusal");

  const r = accept(c.repo, first!.id);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(
    openQueued(c.dir()).map((q) => q.id),
    [second!.id],
  );
  assert.match(c.events(), new RegExp(`"event":"queued-answered","ids":\\["${first!.id}"\\],"by":"accept"`));
  assert.match(readFileSync(join(c.dir(), "work.md"), "utf8"), /\[answered\] Name the flag\?/);
  assert.equal(existsSync(join(c.dir(), "inbox.jsonl")), false, "nothing sent to its session");
  assert.equal(c.state().state, "building", "and the task stays where it was");
});

test("a queued decision lathe saw whose line the session rewrote stays open, marked as no longer in the work file", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "work.md");

  writeFileSync(file, work("- [queue] Name the flag? — Proposal: --all"));
  openQueued(dir);
  writeFileSync(file, work("- [queue] Name the flag? — Proposal: --every"));

  const open = openQueued(dir);

  assert.deepEqual(
    open.map((q) => [q.proposal, q.gone === true]),
    [
      ["--all", true],
      ["--every", false],
    ],
  );
  assert.deepEqual(
    (queuedRefusal(dir, "6")!.data as { queued: { proposal: string; gone?: true }[] }).queued.map(
      (q: { proposal: string; gone?: true }) => [q.proposal, q.gone === true],
    ),
    [
      ["--all", true],
      ["--every", false],
    ],
  );
});

test("a queued decision named twice in one answer is recorded once", (t) => {
  const dir = tempDir(t);

  writeFileSync(join(dir, "work.md"), work("- [queue] Name the flag? — Proposal: --all"));

  const [q] = openQueued(dir);

  answerQueued(dir, [q!.id, q!.id], "accepted", "accept");
  assert.equal(readFileSync(join(dir, "events.jsonl"), "utf8").match(new RegExp(q!.id, "g"))!.length, 2, "once seen, once answered");
});
