import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { createPr } from "../src/deliver-pr.ts";
import { pushTask } from "../src/deliver-push.ts";
import { publishPending } from "../src/orchestrate-publish.ts";
import { commentFrom, issueCreateFrom } from "../src/publications.ts";
import { done } from "../src/output.ts";
import { removeWorktree } from "../src/worktree.ts";
import { resumeTask } from "../src/work.ts";
import { ask, call, prBody, REPO_ID } from "./harness.ts";
import { orchestrator } from "./harness-orchestrate.ts";

test("end to end: two tasks from the orchestrator, one built and delivered, one blocked on a decision answered through it", (t) => {
  const o = orchestrator(t);
  const windows = join(o.home, "windows.txt");

  process.env.FAKE_TMUX_WINDOWS = windows;
  t.after(() => delete process.env.FAKE_TMUX_WINDOWS);

  // The orchestrator starts both, on the user's word, each in its own worktree and window.
  for (const issue of ["6", "7"]) {
    assert.equal(o.start(issue).code, 0);
    assert.equal(o.open(issue, "tmux").data.launcher, "tmux");
  }

  writeFileSync(windows, `@1\tlth-6\t${o.wt("6")}\n@2\tlth-7\t${o.wt("7")}\n`);

  // Task 7's session records a decision it cannot take; task 6's builds and reports.
  o.criteria("7");
  o.move("7", "aligned", "building");
  writeFileSync(join(o.dir("7"), "work.md"), "# 7\n\n## Decisions\n\n- [blocking] Keep the old flag?\n");
  o.built("6");

  // Only the decision waits while task 6's session judges and reviews; then its report.
  assert.deepEqual(
    o.wait().data.waits.map((w: { issue: string; reason: string }) => [w.issue, w.reason]),
    [["7", "decision"]],
  );
  o.reported("6");

  const waits = o
    .wait()
    .data.waits.map((w: { issue: string; reason: string; where: { window?: string } }) => [w.issue, w.reason, w.where.window]);

  assert.deepEqual(waits, [["6", "built", "lth-6"]]);
  assert.match(o.notes(), /task 6.*built.*window lth-6/s);
  assert.match(o.notes(), /task 7.*decision.*window lth-7/s);

  // The user's answer goes back to task 7's session.
  assert.equal(o.send("7", { text: "Drop it.\n" }).code, 0);
  assert.match(o.inbox("7").data.messages[0].text, /Drop it/);

  // The orchestrator delivers task 6 from the main checkout.
  assert.equal(call(() => pushTask(o.repo, o.home, false, "6")).code, 0);

  const file = join(o.home, "pr.md");

  writeFileSync(file, prBody());

  const pr = (approve?: string) =>
    call(() =>
      createPr(
        o.mem.hub,
        o.mem.hub,
        { title: "feat(forge): ship", file, draft: false, approve, attribution: claude.attribution, issue: "6" },
        o.repo,
        o.home,
        ask,
      ),
    );

  assert.equal(pr(pr().data.hash).code, 0);
  assert.equal(o.state("6").state, "in_review");

  // Merged by the user: the task closes and lth work done closes its window.
  o.move("6", "done");

  const removed = call(() => done(removeWorktree(o.repo, REPO_ID, "6")));

  assert.equal(removed.data.window, "closed");
  assert.match(readFileSync(o.tmuxLog, "utf8"), /kill-window -t @1/);
});

test("a task's session leaves a comment and an issue pending; the orchestrating session publishes or turns them down, and the result reaches the session", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.criteria("6");
  o.move("6", "aligned", "building");

  const comment = join(o.home, "comment.md");
  const report = join(o.home, "issue.md");

  writeFileSync(comment, "Found while building: the flag is read twice.\n");
  writeFileSync(report, "Steps: run it twice.\n");

  const held = call(() => commentFrom(o.mem.hub, o.wt("6"), o.home, ask, { issue: "6", file: comment, mentions: [] }));

  assert.equal(held.code, 3, JSON.stringify(held));
  assert.match(held.error!, /pending/);
  assert.match(held.hint!, /lth work wait 6/);
  assert.equal(held.data.hash, undefined, "the task's session never holds the hash");
  assert.doesNotMatch(JSON.stringify(held), /[0-9a-f]{64}/, "nor anything that spells it");

  const heldIssue = call(() =>
    issueCreateFrom(o.mem.hub, o.wt("6"), o.home, ask, { title: "The flag is read twice", file: report, labels: [], assignees: [] }),
  );

  assert.equal(heldIssue.code, 3, JSON.stringify(heldIssue));
  assert.doesNotMatch(JSON.stringify(heldIssue), /[0-9a-f]{64}/, "an issue's hash is not handed back either");
  assert.equal(o.mem.posted.length, 0, "nothing is posted from the task's session");
  assert.equal(o.mem.store.size, 2, "nothing is created from the task's session");

  // The same publication asked twice is pending once.
  call(() => commentFrom(o.mem.hub, o.wt("6"), o.home, ask, { issue: "6", file: comment, mentions: [] }));

  // lth resume lists what is pending, by number and kind, never its hash: what a subagent's hand-back is checked against.
  const resumed = call(() => resumeTask("6", o.repo));

  assert.deepEqual(resumed.data.pending, [
    { n: 1, kind: "comment" },
    { n: 2, kind: "issue" },
  ]);
  assert.doesNotMatch(JSON.stringify(resumed.data.pending), /[0-9a-f]{64}/);

  const previews = o.wait().data.waits.filter((w: { reason: string }) => w.reason === "preview");

  assert.equal(previews.length, 2, JSON.stringify(previews));
  assert.equal(previews[0].publication.kind, "comment");
  assert.equal(previews[0].publication.text, "Found while building: the flag is read twice.\n", "its exact text");
  assert.equal(previews[1].publication.kind, "issue");
  assert.equal(previews[1].publication.title, "The flag is read twice");
  assert.equal(previews[1].publication.text, "Steps: run it twice.\n");
  assert.match(previews[0].detail, /show it with lth work publish 6 1/);
  assert.equal(previews[0].publication.hash, undefined, "no hash before the preview from the main checkout");
  assert.equal(previews[0].publication.preview, undefined, "nor what the task's session said beside the text");
  assert.match(o.notes(), /task 6.*preview/s, "a pending publication waits for the user");

  // The hash the task's session got is not approved before its preview from the main checkout.
  const stored = JSON.parse(readFileSync(join(o.dir("6"), "publications", "1.json"), "utf8")).hash;
  const early = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", { approve: stored }));

  assert.equal(early.code, 3);
  assert.match(early.hint!, /lth work publish 6 1$|lth work publish 6 1;/);
  assert.equal(o.mem.posted.length, 0);

  const shown = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", {}));

  assert.equal(shown.data.text, "Found while building: the flag is read twice.\n");

  const hash: string = shown.data.hash;

  // Approving it from the task's own session is refused: it runs from the orchestrating session.
  const fromTask = call(() => publishPending(() => o.mem.hub, o.agent, o.wt("6"), o.home, ask, "6", "1", { approve: hash }));

  assert.equal(fromTask.code, 3);
  assert.match(fromTask.error!, /orchestrating session/);

  // A hash that is not the one shown publishes nothing.
  const wrong = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", { approve: "0".repeat(64) }));

  assert.equal(wrong.code, 3);
  assert.equal(o.mem.posted.length, 0);

  const published = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", { approve: hash }));

  assert.equal(published.code, 0, JSON.stringify(published));
  assert.equal(o.mem.posted.length, 1);
  assert.equal(o.mem.posted[0]!.body, "Found while building: the flag is read twice.\n");

  const why = join(o.home, "why.md");

  writeFileSync(why, "It is a duplicate of #5.\n");

  const refused = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "2", { reject: why }));

  assert.equal(refused.code, 0, JSON.stringify(refused));
  assert.equal(o.mem.store.size, 2, "a turned-down issue is not created");

  // Done once: neither is published or turned down again, and neither waits any more.
  assert.equal(call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", { approve: hash })).code, 3);
  assert.equal(o.mem.posted.length, 1);
  assert.deepEqual(
    (o.wait().data?.waits ?? []).filter((w: { reason: string }) => w.reason === "preview"),
    [],
  );

  // The result reaches the task's session.
  const got = o.inbox("6").data.messages;

  assert.deepEqual(
    got.map((m: { kind: string }) => m.kind),
    ["publication", "publication"],
  );
  assert.match(got[0].text, /issuecomment-9001/);
  assert.match(got[1].text, /turned down/);
  assert.match(got[1].text, /duplicate of #5/);
});

test("a new issue left pending keeps its blockers and parent, shown in its preview and recorded once published", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.criteria("6");
  o.move("6", "aligned", "building");

  const report = join(o.home, "issue.md");

  writeFileSync(report, "Steps: run it twice.\n");
  call(() =>
    issueCreateFrom(o.mem.hub, o.wt("6"), o.home, ask, {
      title: "The flag is read twice",
      file: report,
      labels: [],
      assignees: [],
      blockedBy: ["6"],
      parent: "6",
    }),
  );

  const shown = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", {}));

  assert.deepEqual([shown.data.blockedBy, shown.data.parent], [["6"], "6"]);

  const published = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", { approve: shown.data.hash }));

  assert.equal(published.code, 0, JSON.stringify(published));
  assert.deepEqual(o.mem.hub.relations(published.data.id), { blockers: [{ id: "6", state: "open" }], parent: "6", children: [] });
});

test("a publication with a finding is stopped in the task's session and is not left pending", (t) => {
  const o = orchestrator(t);

  o.start("6");

  const comment = join(o.home, "comment.md");

  writeFileSync(comment, `See ${o.home}/notes.md\n`);

  const r = call(() => commentFrom(o.mem.hub, o.wt("6"), o.home, ask, { issue: "6", file: comment, mentions: [] }));

  assert.equal(r.code, 3);
  assert.match(r.error!, /home path/);
  assert.equal(o.wait().code, 3, "nothing pending");
});

test("outside a task's worktree, lth comment and lth issue create preview as before", (t) => {
  const o = orchestrator(t);
  const comment = join(o.home, "comment.md");

  writeFileSync(comment, "A note.\n");

  const r = call(() => commentFrom(o.mem.hub, o.repo, o.home, ask, { issue: "6", file: comment, mentions: [] }));

  assert.equal(r.code, 3);
  assert.match(r.error!, /^preview/);
  assert.equal(
    call(() => commentFrom(o.mem.hub, o.repo, o.home, ask, { issue: "6", file: comment, mentions: [], approve: r.data.hash })).code,
    0,
  );
  assert.equal(o.mem.posted.length, 1);
});

test("a pending publication shown from the main checkout runs the scanner and the second review there again", (t) => {
  const o = orchestrator(t);

  o.start("6");

  const comment = join(o.home, "comment.md");

  writeFileSync(comment, "Found while building.\n");
  call(() => commentFrom(o.mem.hub, o.wt("6"), o.home, ask, { issue: "6", file: comment, mentions: [] }));

  // The repo turned public since: the second review is the orchestrating session's own.
  const reviewed: string[] = [];

  const recording = (system: string, input: string) => {
    reviewed.push(input);

    return ask(system, input);
  };

  o.mem.hub.visibility = () => "public";

  const shown = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, recording, "6", "1", {}));

  assert.equal(shown.code, 3, JSON.stringify(shown));
  assert.equal(reviewed.length, 1, "the second review ran from the main checkout");
  assert.equal(shown.data.text, "Found while building.\n");
  assert.ok(shown.data.review, "its review is in the preview");
  assert.match(shown.hint!, new RegExp(`lth work publish 6 1 --approve ${shown.data.hash}`));
});

test("a pending publication that cannot be published as approved says to preview it or turn it down, and stays pending", (t) => {
  const o = orchestrator(t);

  o.start("6");

  const comment = join(o.home, "comment.md");
  const report = join(o.home, "issue.md");

  writeFileSync(comment, "Found while building.\n");
  writeFileSync(report, "Steps.\n");
  o.mem.hub.labels = () => ["bug"];
  call(() => commentFrom(o.mem.hub, o.wt("6"), o.home, ask, { issue: "6", file: comment, mentions: [] }));
  call(() => issueCreateFrom(o.mem.hub, o.wt("6"), o.home, ask, { title: "A bug", file: report, labels: ["bug"], assignees: [] }));

  o.waits();

  const hash: string = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", {})).data.hash;

  // Another tracker now: the approved hash no longer matches what would be published.
  const other = { ...o.mem.hub, name: "elsewhere" };
  const approved = call(() => publishPending(() => other, o.agent, o.repo, o.home, ask, "6", "1", { approve: hash }));

  assert.equal(approved.code, 3);
  assert.match(approved.hint!, /lth work publish 6 1/);
  assert.match(approved.hint!, /--reject --file/);
  assert.doesNotMatch(approved.hint!, /lth comment/);

  // The label is gone from the repo: the preview stops, and the way out is to turn it down.
  o.mem.hub.labels = () => [];

  const stopped = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "2", {}));

  assert.equal(stopped.code, 3);
  assert.match(stopped.error!, /no label bug/);
  assert.match(stopped.hint!, /lth work publish 6 2 --reject --file/);
  assert.equal(o.mem.posted.length, 0);
  assert.equal(o.waits().length, 0, "said once, still pending");
});

test("a pending publication whose stored number is not its own is refused, and writes nothing outside its folder", (t) => {
  const o = orchestrator(t);

  o.start("6");

  const comment = join(o.home, "comment.md");

  writeFileSync(comment, "Found while building.\n");
  call(() => commentFrom(o.mem.hub, o.wt("6"), o.home, ask, { issue: "6", file: comment, mentions: [] }));

  const file = join(o.dir("6"), "publications", "1.json");
  const target = join(o.home, "plan");

  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), n: target }));
  writeFileSync(`${target}.md`, "the user's own notes\n");

  for (const opts of [{}, { reject: comment }]) {
    const r = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", opts));

    assert.equal(r.code, 3, JSON.stringify(r));
  }

  assert.equal(readFileSync(`${target}.md`, "utf8"), "the user's own notes\n");
  assert.equal(existsSync(`${target}.json`), false);
  assert.deepEqual(
    o.waits().filter((w: { reason: string }) => w.reason === "preview"),
    [],
    "not shown as a publication either",
  );
});

test("a link planted in a task's publications folder is never written through", (t) => {
  const o = orchestrator(t);

  o.start("6");

  const comment = join(o.home, "comment.md");

  writeFileSync(comment, "Found while building.\n");
  call(() => commentFrom(o.mem.hub, o.wt("6"), o.home, ask, { issue: "6", file: comment, mentions: [] }));
  call(() => commentFrom(o.mem.hub, o.wt("6"), o.home, ask, { issue: "6", file: comment, mentions: ["jroe"] }));

  const folder = join(o.dir("6"), "publications");
  const body = join(o.home, "victim");
  const record = join(o.home, "record.json");

  writeFileSync(body, "the user's own file\n");
  symlinkSync(body, join(folder, "1.md"));

  // The second's record moved out and linked back: what lth wrote is still read, and never written through.
  renameSync(join(folder, "2.json"), record);
  symlinkSync(record, join(folder, "2.json"));

  const before = readFileSync(record, "utf8");

  assert.equal(call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", {})).code, 3);
  assert.equal(readFileSync(body, "utf8"), "the user's own file\n", "the preview wrote nothing through the link");

  const r = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "2", { reject: comment }));

  assert.equal(readFileSync(record, "utf8"), before, `turning it down wrote nothing through the link: ${JSON.stringify(r)}`);
});

test("a comment posted whose record could not be written is not posted again when approved again", (t) => {
  const o = orchestrator(t);

  o.start("6");

  const comment = join(o.home, "comment.md");

  writeFileSync(comment, "Found while building.\n");
  call(() => commentFrom(o.mem.hub, o.wt("6"), o.home, ask, { issue: "6", file: comment, mentions: [] }));

  const hash: string = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", {})).data.hash;

  // The folder turns into a link once previewed: the record cannot be written after the post.
  const folder = join(o.dir("6"), "publications");
  const moved = join(o.home, "moved");

  renameSync(folder, moved);
  symlinkSync(moved, folder);

  const first = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", { approve: hash }));

  assert.equal(o.mem.posted.length, 1, JSON.stringify(first));
  assert.match(first.data?.warning ?? "", /not recorded/);
  assert.match(o.inbox("6").data.messages[0].text, /issuecomment/, "its session still hears it was published");

  call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", { approve: hash }));
  assert.equal(o.mem.posted.length, 1, "approving it again posts nothing");
});

test("an approved comment is posted even when the same text was posted on that issue before", (t) => {
  const o = orchestrator(t);

  o.start("6");

  const comment = join(o.home, "comment.md");

  writeFileSync(comment, "CI is green again.\n");

  const earlier = call(() => commentFrom(o.mem.hub, o.repo, o.home, ask, { issue: "6", file: comment, mentions: [] }));

  call(() => commentFrom(o.mem.hub, o.repo, o.home, ask, { issue: "6", file: comment, mentions: [], approve: earlier.data.hash }));
  assert.equal(o.mem.posted.length, 1);

  call(() => commentFrom(o.mem.hub, o.wt("6"), o.home, ask, { issue: "6", file: comment, mentions: [] }));

  const hash: string = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", {})).data.hash;
  const r = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", { approve: hash }));

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(o.mem.posted.length, 2, "the user's approved comment is posted");
});

test("a publication of a task that is done is neither published nor turned down", (t) => {
  const o = orchestrator(t);

  o.start("6");

  const comment = join(o.home, "comment.md");

  writeFileSync(comment, "Found while building.\n");
  call(() => commentFrom(o.mem.hub, o.wt("6"), o.home, ask, { issue: "6", file: comment, mentions: [] }));
  writeFileSync(join(o.dir("6"), "state.json"), JSON.stringify({ ...o.state("6"), state: "done" }));

  for (const opts of [{}, { reject: comment }]) {
    const r = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", opts));

    assert.equal(r.code, 3, JSON.stringify(r));
    assert.match(r.error!, /done/);
  }

  assert.equal(o.mem.posted.length, 0);
  assert.equal(existsSync(join(o.dir("6"), "inbox.jsonl")), false, "nothing sent to a closed task's session");
});

test("a pending issue lth created before says so in its preview, and its session hears that nothing new was created", (t) => {
  const o = orchestrator(t);

  o.start("6");

  const report = join(o.home, "issue.md");

  writeFileSync(report, "Steps.\n");

  const opts = { title: "Flaky test in sync", file: report, labels: [], assignees: [] };
  const earlier = call(() => issueCreateFrom(o.mem.hub, o.repo, o.home, ask, opts));

  assert.equal(call(() => issueCreateFrom(o.mem.hub, o.repo, o.home, ask, { ...opts, approve: earlier.data.hash })).code, 0);

  const size = o.mem.store.size;

  call(() => issueCreateFrom(o.mem.hub, o.wt("6"), o.home, ask, opts));

  const shown = call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", {}));

  assert.match(shown.error!, /already created/);
  assert.equal(call(() => publishPending(() => o.mem.hub, o.agent, o.repo, o.home, ask, "6", "1", { approve: shown.data.hash })).code, 0);
  assert.equal(o.mem.store.size, size, "nothing new created");
  assert.match(o.inbox("6").data.messages[0].text, /already existed/);
});
