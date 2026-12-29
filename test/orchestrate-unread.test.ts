import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inboxFile, waitingDir } from "../src/orchestrate-send.ts";
import { waitingOf } from "../src/orchestrate-wait.ts";
import { appendEvent, taskFiles, writeState } from "../src/task.ts";
import { board } from "../src/status.ts";
import { resumeTask } from "../src/work.ts";
import { call, REPO_ID } from "./harness.ts";
import { orchestrator } from "./harness-orchestrate.ts";

type O = ReturnType<typeof orchestrator>;

/** Task 6 opened in a tmux window that is open (in the fake tmux), with one answer sent to it and left unread. */
function windowed(t: Parameters<typeof orchestrator>[0]) {
  const o = orchestrator(t);
  const windows = join(o.home, "windows.txt");

  process.env.FAKE_TMUX_WINDOWS = windows;
  t.after(() => delete process.env.FAKE_TMUX_WINDOWS);
  o.start("6");
  o.open("6", "tmux");
  writeFileSync(windows, `@1\tlth-6\t${o.wt("6")}\n`);
  assert.equal(o.send("6", { text: "Ship it." }).data.delivered, false);

  return { o, windows };
}

/** Moves every time in a jsonl file `minutes` back. */
function back(file: string, minutes: number): void {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  const at = (s: string) => new Date(Date.parse(s) - minutes * 60_000).toISOString();

  writeFileSync(file, lines.map((l) => JSON.stringify({ ...JSON.parse(l), at: at(JSON.parse(l).at) })).join("\n") + "\n");
}

/** The task's messages and its event log, both made `minutes` older. */
function age(o: O, minutes: number): void {
  back(inboxFile(o.dir("6")), minutes);
  back(taskFiles(o.dir("6")).events, minutes);
}

const unreads = (o: O) => o.waits().filter((w: { reason: string }) => w.reason === "unread");

test("an answer a window session leaves unread for 10 minutes, with its task quiet, is reported once, naming its window", (t) => {
  const { o } = windowed(t);

  age(o, 11);

  const r = unreads(o);

  assert.equal(r.length, 1, JSON.stringify(o.waits()));
  assert.equal(r[0].issue, "6");
  assert.equal(r[0].where.window, "lth-6");
  assert.match(r[0].detail, /lth-6/);
  assert.match(r[0].detail, /1 message/);
  assert.deepEqual(unreads(o), [], "said once");
});

test("a newer answer does not put off the report of an older one still unread, nor is counted with it", (t) => {
  const { o } = windowed(t);

  age(o, 11);
  o.send("6", { text: "More." });
  back(taskFiles(o.dir("6")).events, 11);

  const r = unreads(o);

  assert.equal(r.length, 1, JSON.stringify(o.waits()));
  assert.match(r[0].detail, /left 1 message\(s\) unread/, "only the overdue one is counted");
});

test("a window session is not reported before 10 minutes, while its task logs something new, or while it waits", (t) => {
  const { o } = windowed(t);

  assert.deepEqual(unreads(o), [], "too soon");

  // Its task has been quiet a while, but the message came just now.
  back(taskFiles(o.dir("6")).events, 11);
  assert.deepEqual(unreads(o), [], "the message is new");

  // The message is old, but the task logged a step since: its session is at work.
  back(inboxFile(o.dir("6")), 11);
  back(taskFiles(o.dir("6")).events, 11);
  appendEvent(o.dir("6"), { event: "review", lens: "code", round: 1 });
  assert.deepEqual(unreads(o), [], "its task is at work");

  // Quiet again, but a wait runs in its session.
  back(taskFiles(o.dir("6")).events, 11);
  mkdirSync(waitingDir(o.dir("6")), { recursive: true });
  writeFileSync(join(waitingDir(o.dir("6")), "1"), JSON.stringify({ pid: process.pid, until: Date.now() + 60_000 }));
  assert.deepEqual(unreads(o), [], "its session waits");
});

test("an answer left for a task whose window is gone is reported at once, with lth work open", (t) => {
  const { o, windows } = windowed(t);

  writeFileSync(windows, "");

  const r = unreads(o);

  assert.equal(r.length, 1, JSON.stringify(o.waits()));
  assert.match(r[0].detail, /lth work open 6/);
});

test("a tmux that does not answer is not taken as a window gone: the answer waits its 10 quiet minutes", (t) => {
  const { o } = windowed(t);

  process.env.FAKE_TMUX_FAIL = "error connecting to /tmp/tmux-1000/default (Permission denied)";
  t.after(() => delete process.env.FAKE_TMUX_FAIL);
  assert.deepEqual(unreads(o), [], "not said at once");

  age(o, 11);

  const r = unreads(o);

  assert.equal(r.length, 1, JSON.stringify(o.waits()));
  assert.doesNotMatch(r[0].detail, /gone/);
  assert.match(r[0].detail, /tmux did not answer/);
});

test("with no tmux server running, the window is gone: the answer is reported at once, with lth work open", (t) => {
  const { o } = windowed(t);

  t.after(() => delete process.env.FAKE_TMUX_FAIL);

  for (const said of [
    "no server running on /tmp/tmux-1000/default",
    "error connecting to /tmp/tmux-1000/default (No such file or directory)",
  ]) {
    process.env.FAKE_TMUX_FAIL = said;

    const r = waitingOf(o.dir("6"), o.state("6")).filter((w) => w.reason === "unread");

    assert.equal(r.length, 1, said);
    assert.match(r[0]!.detail, /gone[^]*lth work open 6/, said);
  }
});

test("an answer read through lth resume or lth work wait is no longer reported", (t) => {
  const { o } = windowed(t);

  age(o, 11);
  assert.match(call(() => resumeTask("6", o.wt("6"))).data.inbox[0].text, /Ship it/);
  assert.deepEqual(unreads(o), [], "read through lth resume");

  o.send("6", { text: "And then everyone." });
  age(o, 11);
  assert.match(o.inbox("6").data.messages[0].text, /everyone/);
  assert.deepEqual(unreads(o), [], "read through lth work wait");
});

for (const launcher of ["print", "external"] as const) {
  test(`an answer a session opened with ${launcher} leaves unread is reported once its task is quiet, with its worktree`, (t) => {
    const o = orchestrator(t);

    o.start("6");
    o.open("6", launcher);
    o.send("6", { text: "Ship it." });
    assert.deepEqual(unreads(o), [], "too soon: it may be at work");
    age(o, 11);

    const r = unreads(o);

    assert.equal(r.length, 1, JSON.stringify(o.waits()));
    assert.equal(r[0].where.worktree, o.wt("6"));
    assert.match(r[0].detail, /1 message/);
    assert.ok(o.notes().includes(o.wt("6")), "the notification says where");
    assert.deepEqual(unreads(o), [], "said once");
  });
}

test("a session started in a tool that lth work open never opened counts as external, also after one of lathe's that is gone", (t) => {
  const o = orchestrator(t);

  o.start("6");
  appendEvent(o.dir("6"), { event: "opened", launcher: "background", pid: 2 ** 22 + 7 });
  writeState(o.dir("6"), { ...o.state("6"), external: true });

  const r = o.send("6", { text: "Ship it." });

  assert.equal(r.data.warning, undefined, "it does not try to open one");
  assert.ok(r.data.detail.includes(o.wt("6")));
  age(o, 11);
  assert.equal(unreads(o)[0]?.where.worktree, o.wt("6"));
  assert.equal(board(undefined, REPO_ID).tasks[0]?.launcher, "external", "lth status names the same session");
});

for (const launcher of ["print", "external", "background"] as const) {
  test(`a session opened with ${launcher} in a worktree the task no longer has is not its session: lth work open is said`, (t) => {
    const o = orchestrator(t);

    o.start("6");
    appendEvent(o.dir("6"), { event: "opened", launcher, ...(launcher === "background" ? { pid: process.pid } : {}) });
    appendEvent(o.dir("6"), { event: "worktree", path: o.wt("6") });

    const r = o.send("6", { text: "Ship it." });

    assert.equal(r.data.delivered, false);
    assert.match(r.data.detail, /lth work open 6/);
    assert.doesNotMatch(r.data.detail, /give it a turn|still at work/);
    assert.equal(board(undefined, REPO_ID).tasks[0]?.launcher, null);
    age(o, 11);

    const [w] = unreads(o);

    assert.deepEqual(w?.where, {});
    assert.match(w?.detail, /lth work open 6/);
  });
}

for (const launcher of ["print", "external"] as const) {
  test(`an opening with ${launcher} takes the place of a subagent's, and what it leaves unread is reported`, (t) => {
    const o = orchestrator(t);

    o.start("6");
    o.open("6", "subagent");
    o.open("6", launcher);
    o.send("6", { text: "Ship it." });
    age(o, 11);
    assert.equal(unreads(o)[0]?.where.worktree, o.wt("6"));
  });
}
