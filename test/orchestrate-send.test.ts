import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter } from "../src/agent/adapter.ts";
import { claude } from "../src/agent/claude.ts";
import { createPr } from "../src/deliver-pr.ts";
import { pushTask } from "../src/deliver-push.ts";
import { sendTo, waitingDir } from "../src/orchestrate-send.ts";
import { done } from "../src/output.ts";
import { appendEvent } from "../src/task.ts";
import { openTask, removeWorktree } from "../src/worktree.ts";
import { resumeTask, startTask } from "../src/work.ts";
import { ask, call, prBody, REPO_ID } from "./harness.ts";
import { git, lthAsync } from "./helpers.ts";
import { orchestrator } from "./harness-orchestrate.ts";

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
