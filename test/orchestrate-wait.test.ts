import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { setValue, updateUserConfig } from "../src/config.ts";
import { openQueued } from "../src/decisions.ts";
import { notify } from "../src/orchestrate-wait.ts";
import { sendTo } from "../src/orchestrate-send.ts";
import { repoStateDir } from "../src/paths.ts";
import { appendEvent } from "../src/task.ts";
import { call, REPO_ID } from "./harness.ts";
import { orchestrator } from "./harness-orchestrate.ts";

test("lth status --wait returns a task that reached built or blocked, once, and times out when nothing new waits", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.start("7");

  assert.deepEqual(o.waits(), [], "nothing waits yet");

  // Built, but its session has not judged, reviewed and reported yet: nothing to deliver.
  o.built("6");
  assert.deepEqual(o.waits(), [], "built without a report does not wait for the user");
  o.reported("6");

  const first = o.wait();

  assert.equal(first.code, 0, JSON.stringify(first));
  assert.deepEqual(
    first.data.waits.map((w: { issue: string; reason: string }) => [w.issue, w.reason]),
    [["6", "built"]],
  );
  assert.equal(first.data.waits[0].report.summary, "It ships, and says so.", "the hand-over comes with the wait");
  assert.match(first.data.waits[0].report.pullRequest, /^feat\(forge\): ship it/);
  assert.deepEqual(o.waits(), [], "the same thing is not said twice");

  o.criteria("7");
  o.move("7", "aligned", "blocked");

  assert.deepEqual(
    o.wait().data.waits.map((w: { issue: string; reason: string }) => [w.issue, w.reason]),
    [["7", "blocked"]],
  );

  // Back to building and built again on a new commit: a stale report is not said; a new one is.
  o.move("6", "building");
  o.commitIn("6", "b.txt");
  o.move("6", "built");
  assert.deepEqual(o.waits(), [], "the report is for the commit before");
  o.reported("6");
  assert.deepEqual(
    o.wait().data.waits.map((w: { issue: string; reason: string }) => [w.issue, w.reason]),
    [["6", "built"]],
  );
});

test("a queued decision with its proposal does not wait for the user: it is a milestone; a blocking one waits", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.criteria("6");
  o.move("6", "aligned", "building");
  o.wait();
  writeFileSync(join(o.dir("6"), "work.md"), "# 6\n\n## Decisions\n\n- [queue] Name the flag --all? — Proposal: --all, as git does\n");

  const queued = o.wait();

  assert.equal(queued.code, 0, JSON.stringify(queued));
  assert.deepEqual(queued.data.waits, [], "the task goes on with its proposal");
  assert.deepEqual(
    queued.data.progress.map((p: { milestone: string; detail: string }) => [p.milestone, p.detail]),
    [["queued", "Name the flag --all? — Proposal: --all, as git does"]],
  );
  assert.equal(o.notes(), "", "no notification for a queued decision");
  assert.equal(o.wait().code, 3, "said once");

  writeFileSync(
    join(o.dir("6"), "work.md"),
    "# 6\n\n## Decisions\n\n- [queue] Name the flag --all? — Proposal: --all, as git does\n- [queue] Keep the old output?\n",
  );
  assert.deepEqual(
    o.waits().map((w: { reason: string; detail: string }) => [w.reason, w.detail]),
    [["decision", "[queue] Keep the old output?"]],
    "queued without a proposal, it blocks",
  );
});

test("only the orchestrating session records the user's answer to a queued decision: a task's own session cannot", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.criteria("6");
  o.move("6", "aligned", "building");
  writeFileSync(join(o.dir("6"), "work.md"), "# 6\n\n## Decisions\n\n- [queue] Name the flag? — Proposal: --all\n");

  const [q] = openQueued(o.dir("6"));
  const file = join(o.home, "answer.md");
  const send = (cwd: string) => call(() => sendTo(() => o.mem.hub, claude, cwd, "6", { file, ci: false, queued: [q!.id] }));

  writeFileSync(file, "Accepted.\n");

  const own = send(o.wt("6"));

  assert.equal(own.code, 3, JSON.stringify(own));
  assert.match(own.error!, /orchestrating session/);
  assert.equal(openQueued(o.dir("6")).length, 1, "nothing recorded");
  assert.equal(send(o.repo).code, 0);
  assert.deepEqual(openQueued(o.dir("6")), []);
});

test("a different answer to a queued decision goes to the task's session and sends the task back to building", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.criteria("6");
  o.move("6", "aligned", "building");
  o.commitIn("6", "a.txt");
  writeFileSync(join(o.dir("6"), "work.md"), "# 6\n\n## Decisions\n\n- [queue] Name the flag? — Proposal: --all\n");
  o.move("6", "built");

  const [q] = openQueued(o.dir("6"));
  const file = join(o.home, "answer.md");

  writeFileSync(file, "Call it --every.\n");

  // A built task has no pull request yet: the forge is not asked, so a repo without one sends it too.
  const noForge = () => {
    throw new Error("no forge configured");
  };

  const sent = call(() => sendTo(noForge, claude, o.repo, "6", { file, ci: false, queued: [q!.id] }));

  assert.equal(sent.code, 0, JSON.stringify(sent));
  assert.equal(o.state("6").state, "building");
  assert.deepEqual(
    sent.data.sent.queued.map((d: { id: string }) => d.id),
    [q!.id],
    "the session is told which decision",
  );
  assert.match(
    sent.data.sent.text,
    /^Your queued decision "Name the flag\?" \(proposal: --all\) is answered\.\nThe task is back in building/,
  );
  assert.match(sent.data.sent.text, /Call it --every\.\n$/, "the user's words after it, for a subagent continued with this text too");
  assert.match(
    readFileSync(join(o.dir("6"), "work.md"), "utf8"),
    /\[answered\] Name the flag\? — Proposal: --all — Answer: .*Call it --every\./,
    "the user's words in the work file",
  );
  assert.match(o.inbox("6").data.messages[0].text, /--every/);
});

test("a different answer to a queued decision is refused while the task is blocked, and nothing is recorded", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.criteria("6");
  o.move("6", "aligned", "building");
  writeFileSync(join(o.dir("6"), "work.md"), "# 6\n\n## Decisions\n\n- [queue] Name the flag? — Proposal: --all\n");
  o.move("6", "blocked");

  const [q] = openQueued(o.dir("6"));
  const file = join(o.home, "answer.md");

  writeFileSync(file, "Call it --every.\n");

  const sent = call(() => sendTo(() => o.mem.hub, claude, o.repo, "6", { file, ci: false, queued: [q!.id] }));

  assert.equal(sent.code, 3, JSON.stringify(sent));
  assert.match(sent.error!, /blocked/);
  assert.equal(openQueued(o.dir("6")).length, 1, "still open");
});

test("lth status --wait returns an open decision: a blocking line in the work file or a review decision for the user", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.criteria("6");
  o.move("6", "aligned", "building");
  writeFileSync(join(o.dir("6"), "work.md"), "# 6\n\n## Decisions\n\n- [blocking] Ship to everyone or to the team first?\n");

  const r = o.wait();

  assert.equal(r.data.waits[0].reason, "decision");
  assert.match(r.data.waits[0].detail, /everyone or to the team/);
  assert.deepEqual(o.waits(), []);

  o.commitIn("6", "a.txt");
  o.move("6", "built");
  o.wait();

  const decision = {
    title: "Should the flag default on?",
    severity: "P2",
    kind: "decision",
    quote: { path: "a.txt", line: 1, text: "a.txt" },
    confirm: "read a.txt",
    scenario: "a user upgrades",
  };

  o.review("code", [decision], {}, {}, "6", o.wt("6"));

  const found = o.wait();

  assert.equal(found.code, 0, JSON.stringify(found));
  assert.equal(found.data.waits[0].reason, "decision");
  assert.match(found.data.waits[0].detail, /flag default on/);
});

test("lth status --wait returns a preview raised in a task's session until the user approves it", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.criteria("6");
  o.move("6", "aligned", "building");
  appendEvent(o.dir("6"), { event: "judged", round: 3 });
  writeFileSync(join(o.dir("6"), "state.json"), JSON.stringify({ ...o.state("6"), judgeRounds: 3 }));
  o.move("6", "blocked");
  o.wait();

  const unblock = o.move("6", "building");

  assert.equal(unblock.code, 3);

  const r = o.wait();

  assert.equal(r.data.waits[0].reason, "preview");
  assert.match(r.data.waits[0].detail, new RegExp(unblock.data.hash));

  assert.equal(o.move("6", "building", { approve: unblock.data.hash }).code, 0);
  assert.deepEqual(o.waits(), [], "an approved preview no longer waits");
});

test("the notification names the task and its tmux window, or its background session and log", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.start("7");
  o.open("6", "tmux");
  o.open("7", "background");
  o.built("6");
  o.reported("6");

  const r = o.wait();

  assert.equal(r.data.waits[0].where.window, "lth-6");
  assert.equal(r.data.notified, true);
  assert.match(o.notes(), /task 6/);
  assert.match(o.notes(), /window lth-6/);

  o.criteria("7");
  o.move("7", "aligned", "blocked");

  const bg = o.wait();

  assert.match(o.notes(), /task 7/);
  assert.match(o.notes(), new RegExp(`background session.*${bg.data.waits[0].where.log.replaceAll("/", "\\/")}`));
});

test("the notification is skipped with notify.command none, and a command that cannot run is a warning", (t) => {
  const o = orchestrator(t);

  updateUserConfig((doc) => setValue(doc, "notify.command", "none"));
  assert.deepEqual(notify("lathe", "task 6 is built"), { notified: false, reason: "notify.command is none" });

  updateUserConfig((doc) => setValue(doc, "notify.command", join(o.home, "no-such-notifier")));

  const r = notify("lathe", "task 6 is built");

  assert.equal(r.notified, false);
  assert.match(r.reason!, /could not run/);
  assert.equal(o.notes(), "");
});

test("lth status --wait returns a task's milestones in progress, apart from waits, and notifies only when something waits", (t) => {
  const o = orchestrator(t);
  const milestones = (r: { data?: { progress?: { issue: string; milestone: string }[] } }) =>
    (r.data?.progress ?? []).map((p) => [p.issue, p.milestone]);

  o.start("6");
  assert.equal(o.wait().code, 3, "a task started is no milestone yet");

  o.criteria("6");
  o.move("6", "aligned", "building");

  const moved = o.wait();

  assert.equal(moved.code, 0, JSON.stringify(moved));
  assert.deepEqual(moved.data.waits, []);
  assert.deepEqual(milestones(moved), [
    ["6", "aligned"],
    ["6", "building"],
  ]);
  assert.equal(moved.data.notified, false);
  assert.equal(o.notes(), "", "no notification while nothing waits for the user");
  assert.equal(o.wait().code, 3, "a milestone is said once");

  o.commitIn("6", "a.txt");
  o.move("6", "built");
  assert.equal(o.judge({}, "6", o.wt("6")).code, 0);
  assert.equal(o.review("code", [], {}, {}, "6", o.wt("6")).code, 0);

  const rounds = o.wait();

  assert.deepEqual(milestones(rounds), [
    ["6", "built"],
    ["6", "judge"],
    ["6", "review"],
  ]);
  assert.match(rounds.data.progress[1].detail, /round 1/);
  assert.match(rounds.data.progress[2].detail, /code.*round 1/);
  assert.equal(o.notes(), "");

  o.move("6", "building", "blocked");

  const blocked = o.wait();

  assert.deepEqual(milestones(blocked), [
    ["6", "building"],
    ["6", "blocked"],
  ]);
  assert.deepEqual(
    blocked.data.waits.map((w: { reason: string }) => w.reason),
    ["blocked"],
  );
  assert.match(o.notes(), /task 6.*blocked/s, "notified: something waits for the user");
});

test("milestones from before the orchestrating session first waited are not said as new, after an upgrade too", (t) => {
  const o = orchestrator(t);

  // What an orchestrating session wrote before milestones were said.
  mkdirSync(repoStateDir(REPO_ID), { recursive: true });
  writeFileSync(join(repoStateDir(REPO_ID), "orchestrator.json"), JSON.stringify({ seen: [] }));

  o.start("6");
  o.criteria("6");
  o.move("6", "aligned", "building");

  const first = o.wait();

  assert.deepEqual(first.data?.progress ?? [], [], "the history before the first wait is not new");

  o.commitIn("6", "a.txt");
  o.move("6", "built");
  assert.deepEqual(
    o.wait().data.progress.map((p: { milestone: string }) => p.milestone),
    ["built"],
  );
});

test("a judge round's milestone says how many criteria are met", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.wait();
  o.criteria("6");
  o.move("6", "aligned", "building");
  o.commitIn("6", "a.txt");
  o.move("6", "built");
  assert.equal(o.judge({}, "6", o.wt("6")).code, 0);

  const judged = o.wait().data.progress.find((p: { milestone: string }) => p.milestone === "judge");

  assert.match(judged.detail, /round 1: 2 of 2 criteria met/);
});

test("the first lth status --wait in a repo with no task yet waits instead of failing", (t) => {
  const o = orchestrator(t);

  rmSync(repoStateDir(REPO_ID), { recursive: true, force: true });
  assert.deepEqual(o.waits(), []);
  assert.equal(o.wait().code, 3);
});
