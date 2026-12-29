import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inboxFile, waitingDir } from "../src/orchestrate-send.ts";
import { done } from "../src/output.ts";
import { appendEvent } from "../src/task.ts";
import { removeWorktree } from "../src/worktree.ts";
import { recordTurn } from "../src/worktree-wake.ts";
import { startOf } from "../src/worktree-proc.ts";
import { call, REPO_ID } from "./harness.ts";
import { orchestrator } from "./harness-orchestrate.ts";

const PANE = "%7";
const CLI = join(import.meta.dirname, "..", "bin", "lth.js");

/**
 * Task 6 opened in a window of the fake tmux, its pane's process this test's own, recorded as `lth work open` records
 * it. `turn` is what the agent's hooks record of its turns; `pane` changes the pane
 * as tmux lists it.
 */
function windowed(t: Parameters<typeof orchestrator>[0], started = startOf(process.pid)) {
  const o = orchestrator(t);
  const windows = join(o.home, "windows.txt");

  process.env.FAKE_TMUX_WINDOWS = windows;
  t.after(() => delete process.env.FAKE_TMUX_WINDOWS);
  o.start("6");
  appendEvent(o.dir("6"), { event: "opened", launcher: "tmux", pid: process.pid, started });

  const pane = (pid = process.pid, mode = "0") => writeFileSync(windows, `@1\tlth-6\t${o.wt("6")}\t${PANE}\t${pid}\t${mode}\n`);
  const turn = (ended: boolean, pid = process.pid) => recordTurn(o.wt("6"), pid, ended);
  const typed = () => (existsSync(o.tmuxLog) ? readFileSync(o.tmuxLog, "utf8") : "").split("\n").filter((l) => l.startsWith("send-keys"));

  pane();

  return { ...o, pane, turn, typed };
}

/** Sends an answer that must stay in the inbox, with nothing typed. */
function left(o: ReturnType<typeof windowed>, why: string) {
  const r = o.send("6", { text: "yes" });

  assert.equal(r.data.delivered, false, why);
  assert.match(r.data.detail, /^left in the inbox/);
  assert.deepEqual(o.typed(), [], why);
}

test("an answer to a window session whose turn ended is typed into its own pane once, and the answer says so", (t) => {
  const o = windowed(t);

  o.turn(true);

  const r = o.send("6", { text: "Ship $(it) now." });

  assert.equal(r.data.delivered, true, JSON.stringify(r.data));
  assert.match(r.data.detail, /window lth-6.*lth resume 6/);

  const typed = o.typed();

  assert.equal(typed.length, 2);
  assert.match(typed[0]!, new RegExp(`^send-keys -t ${PANE} -l -- .*lth resume 6`));
  assert.equal(typed[1], `send-keys -t ${PANE} Enter`);
  assert.doesNotMatch(typed.join("\n"), /Ship/, "the same line every time, never the message's text");

  assert.equal(o.send("6", { text: "And this." }).data.delivered, false, "its turn is starting: it is not prompted twice");
  assert.equal(o.typed().length, 2);
});

test("nothing is typed into a window whose session works: no turn of it ended, or another started", (t) => {
  const o = windowed(t);

  left(o, "no end recorded");

  o.turn(true);
  o.turn(false);
  left(o, "another turn started");
});

test("nothing is typed into a window whose session waits, or while the user scrolls in its pane", (t) => {
  const o = windowed(t);

  o.turn(true);
  o.pane(process.pid, "1");
  left(o, "tmux would take the keys");

  o.pane();
  mkdirSync(waitingDir(o.dir("6")), { recursive: true });
  writeFileSync(join(waitingDir(o.dir("6")), "1"), JSON.stringify({ pid: process.pid, until: Date.now() + 60000 }));
  assert.equal(o.send("6", { text: "yes" }).data.delivered, true, "its wait reads it");
  assert.deepEqual(o.typed(), []);
});

test("nothing is typed into a window lathe did not open for the task, whatever its name and folder", (t) => {
  const o = windowed(t);

  o.turn(true);
  o.pane(process.ppid);
  left(o, "another process in the pane");
});

test("nothing is typed when the pid lathe recorded is another process's now", (t) => {
  const o = windowed(t, "1");

  writeFileSync(join(o.dir("6"), "turn-ended.json"), JSON.stringify({ pid: process.pid }));
  left(o, "a reused pid");
});

test("the agent's hooks record the end of the window session's turn and its next start, and no other session's", (t) => {
  const o = windowed(t);
  const ended = join(o.dir("6"), "turn-ended.json");
  const hook = (kind: string, pid: number, input: unknown = { cwd: o.wt("6"), session_id: "s1" }) =>
    spawnSync(process.execPath, [CLI, "hook", kind], {
      env: { ...process.env, CLAUDE_PID: String(pid) },
      input: typeof input === "string" ? input : JSON.stringify(input),
      encoding: "utf8",
    });

  // One the window's agent started, or the user's own in the worktree.
  hook("stop", process.ppid);
  assert.equal(existsSync(ended), false, "another session's turn");

  hook("stop", process.pid);
  assert.equal(existsSync(ended), true);

  hook("prompt-submit", process.ppid);
  assert.equal(existsSync(ended), true, "another session's turn");

  const start = hook("prompt-submit", process.pid);

  assert.equal(existsSync(ended), false);
  assert.deepEqual([start.status, start.stdout], [0, ""], "what it prints would go into the session's context");
  assert.equal(hook("prompt-submit", process.pid, "not json").status, 0);

  // A turn no prompt hook announced, or one another tool's stop hook kept going: its tool calls say it works.
  const call = { hook_event_name: "PreToolUse", cwd: o.wt("6"), tool_name: "Read", tool_input: { file_path: join(o.wt("6"), "a.md") } };

  o.turn(true);
  hook("pre-tool", process.ppid, call);
  assert.equal(existsSync(ended), true, "another session's tool call");
  assert.equal(hook("pre-tool", process.pid, call).status, 0);
  assert.equal(existsSync(ended), false);
  left(o, "it works");
});

test("a window session whose wait returned with a message works on it: nothing is typed into it", (t) => {
  const o = windowed(t);

  left(o, "no end recorded yet");
  o.turn(true);
  assert.equal(o.inbox("6").code, 0, "its wait gives it the message");
  left(o, "it works on the message");

  assert.equal(o.inbox("6").code, 0);
  o.turn(true);
  assert.equal(o.inbox("6").code, 3, "nothing sent: its wait timed out");
  assert.equal(o.send("6", { text: "yes" }).data.delivered, true);
  assert.equal(o.typed().length, 2);
});

test("a command only printed does not take the place of the task's window: its idle session is still prompted", (t) => {
  const o = windowed(t);

  o.turn(true);
  assert.equal(o.open("6", "print").data.launcher, "print");
  assert.equal(o.send("6", { text: "yes" }).data.delivered, true);
  assert.equal(o.typed().length, 2);
});

test("a command only printed does not take the place of a background session: ended, it is reported and opened again", (t) => {
  const o = orchestrator(t);

  o.start("6");
  // A session that ended: no process has this pid.
  appendEvent(o.dir("6"), { event: "opened", launcher: "background", pid: 2 ** 22 + 7 });
  o.open("6", "print");

  const reasons = () => o.waits().map((w: { reason: string }) => w.reason);

  assert.deepEqual(reasons(), ["stalled"], "it ended with nothing handed over");

  writeFileSync(inboxFile(o.dir("6")), JSON.stringify({ n: 1, at: new Date().toISOString(), kind: "answer", text: "yes" }) + "\n");
  assert.deepEqual(reasons(), ["unread"]);

  const r = o.send("6", { text: "no" });

  assert.equal(r.data.delivered, true);
  assert.match(r.data.detail, /opened again/);
  call(() => done(removeWorktree(o.repo, REPO_ID, "6")));
});
