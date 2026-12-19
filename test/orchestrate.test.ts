import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter } from "../src/agent/adapter.ts";
import { claude } from "../src/agent/claude.ts";
import { setValue, updateUserConfig } from "../src/config.ts";
import { openQueued } from "../src/decisions.ts";
import type { RawIssue } from "../src/contract.ts";
import { createPr, pushTask } from "../src/deliver.ts";
import { notify, publishPending, sendTo, waitFor, waitingDir, waitStatus } from "../src/orchestrate.ts";
import { commentFrom, issueCreateFrom } from "../src/publications.ts";
import { done } from "../src/output.ts";
import { repoStateDir } from "../src/paths.ts";
import { reportTask } from "../src/sessions.ts";
import { appendEvent } from "../src/task.ts";
import { openTask, removeWorktree, type Launcher } from "../src/worktree.ts";
import { resumeTask, startTask } from "../src/work.ts";
import { ask, call, cycle, issueOf, prBody, REPO_ID } from "./harness.ts";
import { git, lthAsync, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

const second = (): RawIssue => ({
  ...issueOf(),
  id: "7",
  title: "Second task",
  url: "https://github.com/owner/repo/issues/7",
  labels: ["type/feature", "area/core"],
});

/**
 * The cycle's repo with two issues (6 and 7), a fake tmux and the agent's stand-in first on PATH, and a
 * stand-in notifier as the user's `notify.command`: each call's arguments, one per line, in `notified`.
 */
function orchestrator(t: T) {
  const c = cycle(t, [issueOf(), second()]);
  const bin = join(tempDir(t), "bin");
  const tmuxLog = join(bin, "..", "tmux.log");
  const notified = join(bin, "..", "notified.log");

  mkdirSync(bin);
  writeFileSync(
    join(bin, "tmux"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${tmuxLog}'\nif [ "$1" = list-panes ] && [ -f "$FAKE_TMUX_WINDOWS" ]; then cat "$FAKE_TMUX_WINDOWS"; fi\n`,
    {
      mode: 0o755,
    },
  );
  writeFileSync(join(bin, "notify"), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${notified}'\nprintf -- '--\\n' >> '${notified}'\n`, {
    mode: 0o755,
  });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  updateUserConfig((doc) => setValue(doc, "notify.command", join(bin, "notify")));

  /** The agent's adapter, its background session a process that waits a minute in the worktree. */
  const agent: AgentAdapter = { ...claude, backgroundCommand: () => [process.execPath, "-e", "setTimeout(() => {}, 60000)"] };

  const start = (issue: string) => call(() => startTask(c.mem.hub, issue, c.repo, undefined, true));
  const open = (issue: string, launcher: Launcher) => call(() => done(openTask(agent, REPO_ID, issue, launcher)));
  const wt = (issue: string): string => c.state(issue).worktree;
  const wait = (timeout = 0) => call(() => waitStatus(REPO_ID, { timeout }));
  /** What waits for the user, whatever milestones come with it. */
  const waits = (timeout = 0) => wait(timeout).data?.waits ?? [];

  const send = (issue: string, opts: { text?: string; ci?: boolean } = {}) => {
    const file = join(c.home, `send-${issue}.md`);

    if (opts.text !== undefined) writeFileSync(file, opts.text);

    return call(() =>
      sendTo(() => c.mem.hub, agent, c.repo, issue, { file: opts.text !== undefined ? file : undefined, ci: opts.ci === true }),
    );
  };

  const inbox = (issue: string, timeout = 0) => call(() => waitFor(wt(issue), issue, timeout));
  const notes = () => (existsSync(notified) ? readFileSync(notified, "utf8") : "");

  const commitIn = (issue: string, file: string) => {
    writeFileSync(join(wt(issue), file), `${file}\n`);
    git(wt(issue), c.env, "add", file);
    git(wt(issue), c.env, "commit", "-q", "-m", `feat(forge): ${file}`);
  };

  /** Task `issue` built in its worktree: criteria checked, a commit, moved to built with evidence. */
  const built = (issue: string) => {
    c.criteria(issue);
    commitIn(issue, `${issue}.txt`);
    c.move(issue, "aligned", "building", "built");
    writeFileSync(
      join(c.dir(issue), "work.md"),
      `# ${issue}\n\n## Criteria\n\n- [x] It ships.\n- [x] It says so.\n\n## Evidence\n\nnode --test passed.\n\n## Decisions\n\nnone\n\n## Summary\n\nIt ships, and says so.\n\n## Pull request\n\nfeat(forge): ship it\n\n## Problem\nCloses #6\n`,
    );
  };

  /** Judged and reviewed clean on its worktree's HEAD, then reported by its session. */
  const reported = (issue: string) => {
    assert.equal(c.judge({}, issue, wt(issue)).code, 0);
    assert.equal(c.review("code", [], {}, {}, issue, wt(issue)).code, 0);
    assert.equal(c.review("security", [], {}, {}, issue, wt(issue)).code, 0);
    assert.equal(call(() => reportTask(wt(issue))).code, 0);
  };

  return { ...c, tmuxLog, agent, start, open, wt, wait, waits, send, inbox, notes, commitIn, built, reported };
}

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

test("an answer sent from the orchestrating session reaches the task's session once, through lth work wait or lth resume", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.open("6", "tmux");

  assert.equal(o.inbox("6").code, 3, "nothing sent yet");

  const sent = o.send("6", { text: "Ship to the team first.\n" });

  assert.equal(sent.code, 0, JSON.stringify(sent));

  // Read from the orchestrating session, it stays for the task's session.
  assert.match(call(() => resumeTask("6", o.repo)).data.inbox[0].text, /team first/);

  const got = o.inbox("6");

  assert.equal(got.code, 0);
  assert.equal(got.data.messages[0].kind, "answer");
  assert.match(got.data.messages[0].text, /team first/);
  assert.equal(o.inbox("6").code, 3, "read once");
  assert.equal(call(() => resumeTask("6", o.wt("6"))).data.inbox, undefined);

  // A session opened again reads it through lth resume, once: lth work wait does not give it again.
  o.send("6", { text: "And then everyone.\n" });
  assert.match(call(() => resumeTask("6", o.wt("6"))).data.inbox[0].text, /everyone/);
  assert.equal(o.inbox("6").code, 3, "lth resume in the task's session read it");
  assert.equal(o.send("6").code, 1, "an answer needs its text");
});

test("an answer is delivered only while the task's session waits for it; otherwise it says it was left in the inbox", (t) => {
  const o = orchestrator(t);
  const windows = join(o.home, "windows.txt");

  process.env.FAKE_TMUX_WINDOWS = windows;
  t.after(() => delete process.env.FAKE_TMUX_WINDOWS);
  o.start("6");
  o.open("6", "tmux");
  writeFileSync(windows, `@1\tlth-6\t${o.wt("6")}\n`);

  // Its window is open, and nothing in it waits.
  const open = o.send("6", { text: "yes" });

  assert.equal(open.data.delivered, false);
  assert.match(open.data.detail, /^left in the inbox/);
  assert.match(open.data.detail, /not waiting/);

  // A marker left by a wait that ended, or whose process is gone, says nobody waits.
  mkdirSync(waitingDir(o.dir("6")), { recursive: true });
  writeFileSync(join(waitingDir(o.dir("6")), "1"), JSON.stringify({ pid: process.pid, until: Date.now() - 1000 }));
  writeFileSync(join(waitingDir(o.dir("6")), "2"), JSON.stringify({ pid: 2 ** 22 + 7, until: Date.now() + 60000 }));
  assert.equal(o.send("6", { text: "stale" }).data.delivered, false);

  writeFileSync(windows, "");

  const gone = o.send("6", { text: "no" });

  assert.equal(gone.data.delivered, false);
  assert.match(gone.data.detail, /lth work open 6/);
});

test("lth work wait in the task's session is seen while it waits: what is sent then is delivered, and two waits keep their own marks", async (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.open("6", "tmux");

  const env = { ...o.env, LTH_POLL_MS: "100" };
  const first = lthAsync(o.wt("6"), env, "work", "wait", "6", "--timeout", "30");
  const second = lthAsync(o.wt("6"), env, "work", "wait", "6", "--timeout", "1");
  const marks = () => (existsSync(waitingDir(o.dir("6"))) ? readdirSync(waitingDir(o.dir("6"))).length : 0);
  const until = Date.now() + 10000;

  while (marks() < 2 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.equal(marks(), 2, "each wait marks itself");

  // The short one times out: the other still waits.
  assert.equal((await second).code, 3);
  assert.equal(marks(), 1);

  const r = o.send("6", { text: "yes" });

  assert.equal(r.data.delivered, true, JSON.stringify(r.data));

  const got = await first;

  assert.equal(got.json.data.messages[0].text, "yes");
  assert.equal(marks(), 0, "a wait that returned is no longer seen");
});

test("a background session that ended with an answer unread waits for the orchestrator to open it again", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.open("6", "background");

  const busy = o.send("6", { text: "yes" });

  assert.equal(busy.data.delivered, false, "its session is at work, not waiting");
  assert.match(busy.data.detail, /still at work/);
  assert.deepEqual(o.waits(), [], "its session still runs");

  // Its turn ended before it read the answer.
  appendEvent(o.dir("6"), { event: "opened", launcher: "background", pid: 2 ** 22 + 7 });

  const r = o.wait();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(
    r.data.waits.map((w: { reason: string }) => w.reason),
    ["unread"],
    "a message unread is what waits, not a stalled session",
  );
  assert.match(r.data.waits[0].detail, /lth work open 6 --launcher background/);
  call(() => done(removeWorktree(o.repo, REPO_ID, "6")));
});

test("a background session that ended with its task neither built nor blocked, and nothing to answer, is stalled once, naming its log (#121)", (t) => {
  const o = orchestrator(t);
  const reasons = () => o.waits().map((w: { issue: string; reason: string }) => [w.issue, w.reason]);
  /** Its session ended: a pid that runs no more. */
  const ended = (issue: string, pid = 2 ** 22 + 7) => appendEvent(o.dir(issue), { event: "opened", launcher: "background", pid });

  o.start("6");
  o.start("7");
  o.open("6", "background");
  o.criteria("6");
  o.move("6", "aligned", "building");
  assert.deepEqual(reasons(), [], "its session still runs");

  ended("6");

  const r = o.wait();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(
    r.data.waits.map((w: { reason: string }) => w.reason),
    ["stalled"],
  );
  assert.equal(r.data.waits[0].where.log, join(o.dir("6"), "session.log"));
  assert.ok(r.data.waits[0].detail.includes(join(o.dir("6"), "session.log")), "its detail names its log");
  assert.equal(r.data.notified, true);
  assert.match(o.notes(), /task 6 \(stalled/);
  assert.deepEqual(reasons(), [], "said once per ended session");

  // Opened again, and ended again without handing anything over: said again.
  ended("6", 2 ** 22 + 9);
  assert.deepEqual(reasons(), [["6", "stalled"]]);

  // Built without a fresh report is not handed over either; with one, it is built, not stalled.
  o.built("6");
  ended("6", 2 ** 22 + 11);
  assert.deepEqual(reasons(), [["6", "stalled"]]);
  o.reported("6");
  assert.deepEqual(reasons(), [["6", "built"]]);

  // Delivered, its session that ended before is not stalled; one opened again after, and ended, is.
  for (const [state, pid] of [
    ["delivering", 2 ** 22 + 17],
    ["in_review", 2 ** 22 + 19],
  ] as const) {
    assert.equal(o.move("6", state).code, 0, state);
    assert.deepEqual(reasons(), [], `${state}: its session ended before the move`);
    ended("6", pid);
    assert.deepEqual(reasons(), [["6", "stalled"]], `${state}: opened again and ended`);
  }

  // A review's decision is left for the preview, and its session goes on: when it ends, it has stalled.
  o.open("7", "background");
  o.criteria("7");
  o.move("7", "aligned", "building");
  o.commitIn("7", "a.txt");

  const decision = {
    title: "Should the flag default on?",
    severity: "P2",
    kind: "decision",
    quote: { path: "a.txt", line: 1, text: "a.txt" },
    confirm: "read a.txt",
    scenario: "a user upgrades",
  };

  o.review("code", [decision], {}, {}, "7", o.wt("7"));
  assert.deepEqual(reasons(), [["7", "decision"]]);
  ended("7", 2 ** 22 + 15);
  assert.deepEqual(reasons(), [["7", "stalled"]]);

  // An open decision in its work file, or a block, is what it handed over: not stalled.
  writeFileSync(join(o.dir("7"), "work.md"), "# 7\n\n## Decisions\n\n- [blocking] Ship to everyone?\n");
  ended("7");
  assert.deepEqual(reasons(), [["7", "decision"]]);
  writeFileSync(join(o.dir("7"), "work.md"), "# 7\n");
  o.move("7", "blocked");
  ended("7", 2 ** 22 + 13);
  assert.deepEqual(reasons(), [["7", "blocked"]]);
});

test("a built task without its own worktree is not reported: it has no task session to hand over from", (t) => {
  const o = orchestrator(t);

  call(() => startTask(o.mem.hub, "6", o.repo));
  o.criteria("6");
  o.commit("a.txt", "hello\n");
  o.move("6", "aligned", "building", "built");
  assert.deepEqual(o.waits(), []);
});

test("a background session that cannot be opened again leaves the answer queued once, with a warning", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.open("6", "background");
  appendEvent(o.dir("6"), { event: "opened", launcher: "background", pid: 2 ** 22 + 7 });

  const broken: AgentAdapter = { ...o.agent, backgroundCommand: () => [join(o.home, "no-such-agent")] };
  const file = join(o.home, "answer.md");

  writeFileSync(file, "yes");

  const r = call(() => sendTo(() => o.mem.hub, broken, o.repo, "6", { file, ci: false }));

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.delivered, false);
  assert.match(r.data.detail, /^left in the inbox/);
  assert.match(r.data.warning, /no-such-agent/);
  assert.equal(o.inbox("6").data.messages.length, 1);
  call(() => done(removeWorktree(o.repo, REPO_ID, "6")));
});

test("an answer to a background session that has ended opens it again continuing its conversation; one still running is not opened twice", (t) => {
  const o = orchestrator(t);
  const specs: { resume?: boolean }[] = [];
  let left = false;
  const agent: AgentAdapter = {
    ...o.agent,
    // Its first session leaves a conversation in the worktree once it runs.
    canContinue: () => left,
    backgroundCommand: (spec) => {
      specs.push(spec);

      return o.agent.backgroundCommand(spec);
    },
  };

  const send = (text: string) => {
    const file = join(o.home, "answer.md");

    writeFileSync(file, text);

    return call(() => sendTo(() => o.mem.hub, agent, o.repo, "6", { file, ci: false }));
  };

  const opened = () =>
    o
      .events("6")
      .split("\n")
      .filter((l) => l.includes('"opened"')).length;

  o.start("6");
  // A conversation left in the same path by an earlier start of the issue: the first open does not continue it.
  left = true;
  call(() => done(openTask(agent, REPO_ID, "6", "background")));
  assert.equal(send("yes").data.delivered, false);
  assert.equal(opened(), 1);

  // Its session ended: a pid that runs no more.
  appendEvent(o.dir("6"), { event: "opened", launcher: "background", pid: 2 ** 22 + 7 });

  const r = send("no");

  assert.equal(r.data.delivered, true);
  assert.match(r.data.detail, /opened again/);
  assert.equal(opened(), 3);
  assert.deepEqual(
    specs.map((s) => s.resume === true),
    [false, true],
    "the first session starts fresh, the one opened again continues it",
  );

  // A session that left no conversation is not continued: --continue would find nothing.
  left = false;
  appendEvent(o.dir("6"), { event: "opened", launcher: "background", pid: 2 ** 22 + 9 });
  send("again");
  assert.equal(specs.at(-1)!.resume === true, false);
  call(() => done(removeWorktree(o.repo, REPO_ID, "6")));
});

test("a CI failure caused by the change goes back to the task's session and moves it back to building", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.open("6", "tmux");
  o.built("6");
  o.reported("6");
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

  const sha = git(o.wt("6"), o.env, "rev-parse", "HEAD");

  o.mem.pulls[0]!.headSha = sha;
  o.mem.checks[sha] = [{ name: "test", state: "success" }];
  assert.equal(o.send("6", { ci: true }).code, 3, "green: nothing to send");

  o.mem.checks[sha] = [{ name: "test", state: "failure", url: "https://ci.example/1" }];

  const r = o.send("6", { ci: true, text: "The new test fails on Node 24.\n" });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(o.state("6").state, "building");

  const got = o.inbox("6");

  assert.equal(got.data.messages[0].kind, "ci");
  assert.deepEqual(got.data.messages[0].failing, ["test"]);
  assert.match(got.data.messages[0].text, /Node 24/);

  // Built again in its session while the pull request still carries the red commit: sent again, back to building.
  o.move("6", "built");
  assert.equal(o.send("6", { ci: true }).code, 0);
  assert.equal(o.state("6").state, "building");
});

test("a CI failure that is not the change's is not sent: red on the base too", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.built("6");
  o.reported("6");
  call(() => pushTask(o.repo, o.home, false, "6"));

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

  pr(pr().data.hash);

  const sha = git(o.wt("6"), o.env, "rev-parse", "HEAD");
  const base = git(o.repo, o.env, "rev-parse", "main");

  o.mem.pulls[0]!.headSha = sha;
  o.mem.checks[sha] = [{ name: "test", state: "failure" }];
  o.mem.checks[base] = [{ name: "test", state: "failure" }];
  o.mem.bases.main = { baseSha: base, behindBy: 0 };

  const r = o.send("6", { ci: true });

  assert.equal(r.code, 3);
  assert.match(r.error!, /red-on-base/);
  assert.equal(o.state("6").state, "in_review");
});

test("a CI failure of the change is not sent after three attempts that did not turn CI green", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.built("6");
  o.reported("6");
  call(() => pushTask(o.repo, o.home, false, "6"));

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

  pr(pr().data.hash);

  const sha = git(o.wt("6"), o.env, "rev-parse", "HEAD");

  o.mem.pulls[0]!.headSha = sha;
  o.mem.checks[sha] = [{ name: "test", state: "failure" }];

  // Three rebases recorded, the last on the commit the pull request carries.
  for (const attempt of [1, 2, 3]) appendEvent(o.dir("6"), { event: "pushed", sha, attempt, answers: "stale-base" });

  const r = o.send("6", { ci: true });

  assert.equal(r.code, 3);
  assert.match(r.hint!, /hand it to the user/);
  assert.equal(o.state("6").state, "in_review");
});

test("a CI failure on a commit older than the task's branch is not sent: push the fix first", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.built("6");
  o.reported("6");
  call(() => pushTask(o.repo, o.home, false, "6"));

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

  pr(pr().data.hash);

  const sha = git(o.wt("6"), o.env, "rev-parse", "HEAD");

  o.mem.pulls[0]!.headSha = sha;
  o.mem.checks[sha] = [{ name: "test", state: "failure" }];
  o.move("6", "building");
  o.commitIn("6", "fix.txt");

  const r = o.send("6", { ci: true });

  assert.equal(r.code, 3);
  assert.match(r.hint!, /push/);
});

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

test("the first lth status --wait in a repo with no task yet waits instead of failing", (t) => {
  const o = orchestrator(t);

  rmSync(repoStateDir(REPO_ID), { recursive: true, force: true });
  assert.deepEqual(o.waits(), []);
  assert.equal(o.wait().code, 3);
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
