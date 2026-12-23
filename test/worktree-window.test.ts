import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { taskDir } from "../src/task.ts";
import { alive, psStart } from "../src/worktree-proc.ts";
import { REPO_ID } from "./harness.ts";
import { liveTmux, setup } from "./harness-tasks.ts";

/** The session `lth work open` starts in the task's tmux window, and what `lth work done` does with it (#207). */

const skip = !existsSync("/proc/self");

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

type Left = { running: { pid: number; command: string; task: boolean }[] };

/** Task 6 closed, its session open in a live window running `agent` (node code), up once it writes the ready file. */
function closedTask(t: Parameters<typeof setup>[0], agent: string, waitMs = 300) {
  const s = setup(t);
  const tmux = liveTmux(t, s.bin);
  const ready = join(s.home, "ready");
  const code = `${agent}; setInterval(() => {}, 1000); require("node:fs").writeFileSync(${JSON.stringify(ready)}, "")`;
  const script = join(s.home, "agent.cjs");

  writeFileSync(script, code);
  writeFileSync(join(s.bin, "claude"), `#!/bin/sh\nexec '${process.execPath}' '${script}'\n`, { mode: 0o755 });
  process.env.LTH_END_MS = String(waitMs);
  s.start("6", { worktree: true });
  s.open("6", "tmux");

  const until = Date.now() + 5000;

  while (!existsSync(ready) && Date.now() < until) pause(20);

  assert.ok(existsSync(ready), "the session is up");
  s.toDone("6");

  return { ...s, tmux, wt: join(s.worktrees, "feat", "6-task-6"), pid: tmux.session() };
}

const STUBBORN = 'process.on("SIGHUP", () => {}); process.on("SIGTERM", () => {})';

test("the task's session outlives its closed window for a moment: lth work done waits for it, then removes the worktree", { skip }, (t) => {
  // Why it was found running (#207): closing the window only signals the session, which takes a while to end.
  const { remove, wt, pid } = closedTask(t, 'process.on("SIGHUP", () => setTimeout(() => process.exit(0), 700))', 10_000);
  const r = remove("6");

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.window, "closed");
  assert.equal(r.data.processes, "none", "it ended by itself");
  assert.equal(alive(pid), false);
  assert.equal(existsSync(wt), false);
});

test("a task's session that does not end keeps the worktree and is named the task's; --stop ends it and removes it", { skip }, (t) => {
  const { remove, wt, pid, tmux } = closedTask(t, STUBBORN);
  const kept = remove("6");

  assert.equal(kept.code, 3, JSON.stringify(kept));
  assert.deepEqual(
    (kept.data as Left).running.map((r) => [r.pid, r.task]),
    [[pid, true]],
  );
  assert.match(kept.hint!, /lth work done 6 --stop/);
  assert.ok(alive(pid) && existsSync(wt), "nothing stopped, nothing removed");

  const r = remove("6", undefined, true);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.processes, "stopped 1");
  assert.equal(alive(pid), false);
  assert.deepEqual(tmux.rows(), [], "its window is closed");
  assert.equal(existsSync(wt), false);
});

test("what the task's session started, in a session of its own, goes with it on --stop", { skip }, (t) => {
  const child = `const c = require("node:child_process").spawn("sleep", ["60"], { detached: true, stdio: "ignore", env: { ...process.env, CLAUDE_PID: String(process.pid) } }); require("node:fs").writeFileSync(process.env.HOME + "/child", String(c.pid))`;
  const { home, remove, pid } = closedTask(t, child);
  const started = Number(readFileSync(join(home, "child"), "utf8"));

  t.after(() => alive(started) && process.kill(started, "SIGKILL"));

  const kept = remove("6");

  assert.equal(alive(pid), false, "the session ended with its window");
  assert.deepEqual(
    (kept.data as Left).running.map((r) => [r.pid, r.task]),
    [[started, true]],
  );

  const r = remove("6", undefined, true);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(alive(started), false);
});

test("a process of the user's next to the task's session is never stopped, and keeps the worktree", { skip }, (t) => {
  const { remove, wt, pid, tmux } = closedTask(t, STUBBORN);
  const user = tmux.user(wt);
  const whose = (r: { data?: unknown }) => Object.fromEntries((r.data as Left).running.map((p) => [p.pid, p.task]));
  const kept = remove("6");

  assert.equal(kept.code, 3);
  assert.deepEqual(whose(kept), { [pid]: true, [user]: false });
  assert.ok(alive(pid) && alive(user));

  const stopped = remove("6", undefined, true);

  assert.equal(stopped.code, 3, JSON.stringify(stopped));
  assert.deepEqual(whose(stopped), { [user]: false });
  assert.doesNotMatch(stopped.hint!, /--stop/, "asking again would stop nothing");
  assert.equal(alive(pid), false);
  assert.ok(alive(user) && existsSync(wt));
});

test("a pane the user opened in the task's window is left when lth closes the task's", { skip }, (t) => {
  const { remove, wt, pid, tmux } = closedTask(t, "0", 10_000);
  const user = tmux.user(wt, true);

  for (const stop of [false, true]) {
    const r = remove("6", undefined, stop);

    assert.equal(r.code, 3, JSON.stringify(r));
    assert.deepEqual(
      (r.data as Left).running.map((p) => [p.pid, p.task]),
      [[user, false]],
    );
    assert.equal(alive(user), true, "the user's pane");
    assert.equal(alive(pid), false, "the task's pane was closed");
  }
});

test("a recorded window session whose pid another process now holds is not the task's", { skip }, (t) => {
  const { remove, wt, tmux } = closedTask(t, "0", 10_000);
  const user = tmux.user(wt);

  appendFileSync(
    join(taskDir(REPO_ID, "6"), "events.jsonl"),
    JSON.stringify({ event: "opened", launcher: "tmux", pid: user, started: "1" }) + "\n",
  );

  const r = remove("6", undefined, true);

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.deepEqual(
    (r.data as Left).running.map((p) => [p.pid, p.task]),
    [[user, false]],
  );
  assert.equal(alive(user), true);
});

test("a pane whose folder tmux cannot say still counts: the task's window is not closed whole", { skip }, (t) => {
  const { home, remove, pid, tmux } = closedTask(t, "0", 10_000);
  const user = tmux.user(home, true, "");
  const r = remove("6");

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.window, "left: other panes in it");
  assert.equal(alive(pid), false, "the task's pane was closed");
  assert.equal(alive(user), true, "the user's pane");
});

test("a task's session that left the worktree's folder is still named, keeps the worktree, and ends with --stop", { skip }, (t) => {
  const { remove, wt, pid, tmux } = closedTask(t, `${STUBBORN}; process.chdir("/")`);

  tmux.move("/");

  const kept = remove("6");

  assert.equal(kept.code, 3, JSON.stringify(kept));
  assert.deepEqual(
    (kept.data as Left).running.map((r) => [r.pid, r.task]),
    [[pid, true]],
  );
  assert.deepEqual(tmux.rows(), [], "its window is found by its process");
  assert.ok(alive(pid) && existsSync(wt));

  const r = remove("6", undefined, true);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(alive(pid), false);
  assert.equal(existsSync(wt), false);
});

/** The task's log as lathe wrote it before it recorded the window's process. */
function forgetProcess() {
  const file = join(taskDir(REPO_ID, "6"), "events.jsonl");
  const events = readFileSync(file, "utf8").trim().split("\n");

  writeFileSync(file, events.map((l) => JSON.stringify({ ...JSON.parse(l), pid: undefined, started: undefined }) + "\n").join(""));
}

test("a window with no recorded process and more than one pane is left open and named, the worktree kept", { skip }, (t) => {
  const { home, remove, wt, pid, tmux } = closedTask(t, "0");
  const user = tmux.user(home, true);

  forgetProcess();

  for (const stop of [false, true]) {
    const r = remove("6", undefined, stop);

    assert.equal(r.code, 3, JSON.stringify(r));
    assert.equal((r.data as { window?: string }).window, "lth-6");
    assert.match(r.hint!, /close the tmux window lth-6/);
    assert.ok(alive(pid) && alive(user) && existsSync(wt), "nothing stopped, nothing removed");
  }
});

test("a window with no recorded process and a single pane is closed", { skip }, (t) => {
  const { remove, tmux } = closedTask(t, "0");

  forgetProcess();
  remove("6");

  assert.deepEqual(tmux.rows(), []);
});

test("when a process started, as ps says it, does not change with the time zone", (t) => {
  const zone = process.env.TZ;

  t.after(() => (zone === undefined ? delete process.env.TZ : (process.env.TZ = zone)));

  const starts = ["Asia/Tokyo", "America/Lima"].map((tz) => {
    process.env.TZ = tz;

    return psStart(process.pid);
  });

  assert.ok(starts[0]);
  assert.equal(starts[0], starts[1]);
});
