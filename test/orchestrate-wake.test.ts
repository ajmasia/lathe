import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitingDir } from "../src/orchestrate-send.ts";
import { eventsOf } from "../src/orchestrate-wait.ts";
import { board } from "../src/status.ts";
import { appendEvent } from "../src/task.ts";
import { recordTurn } from "../src/worktree-wake.ts";
import { startOf } from "../src/worktree-proc.ts";
import { REPO_ID } from "./harness.ts";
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

/** A pid no process has: a session that ended. */
const ENDED = 2 ** 22 + 7;

for (const launcher of ["print", "external"] as const) {
  test(`an opening with ${launcher} takes the place of a session lathe opened only once that one is gone`, (t) => {
    const o = orchestrator(t);
    const opened = (issue: string) => board(undefined, REPO_ID).tasks.find((row) => row.issue === issue)?.launcher;

    for (const [issue, own, session] of [
      ["6", "background", { pid: process.pid, started: startOf(process.pid) }],
      ["7", "tmux", { pid: ENDED, started: "1" }],
    ] as const) {
      o.start(issue);
      appendEvent(o.dir(issue), { event: "opened", launcher: own, ...session });
      o.open(issue, launcher);
    }

    assert.equal(opened("6"), "background", "still alive");
    assert.equal(opened("7"), launcher, "gone");

    // One opened after it and gone does not hide that it still runs.
    appendEvent(o.dir("6"), { event: "opened", launcher: "tmux", pid: ENDED, started: "1" });
    o.open("6", launcher);
    assert.equal(opened("6"), "background", "an earlier one still alive");

    // A pid given to another process since is not the session's.
    appendEvent(o.dir("7"), { event: "opened", launcher: "background", pid: process.pid, started: "1" });
    o.open("7", launcher);
    assert.equal(opened("7"), launcher);
  });

  test(`once a session was opened with ${launcher}, lth work send opens no background session beside it`, (t) => {
    const o = orchestrator(t);

    o.start("6");
    appendEvent(o.dir("6"), { event: "opened", launcher: "background", pid: ENDED });
    o.open("6", launcher);

    const r = o.send("6", { text: "yes" });

    assert.equal(r.data.delivered, false, JSON.stringify(r.data));
    assert.ok(r.data.detail.includes(o.wt("6")), "says where its session is");
    assert.equal(eventsOf(o.dir("6")).filter((e) => e.event === "opened").length, 2, "none opened again");
  });
}

test("a turn a prompt starts in a task's session is told that unread messages wait, never their text", (t) => {
  const o = orchestrator(t);

  const prompt = (cwd: string) => {
    const r = spawnSync(process.execPath, [CLI, "hook", "prompt-submit"], {
      env: process.env,
      input: JSON.stringify({ cwd, session_id: "s1" }),
      encoding: "utf8",
    });

    assert.equal(r.status, 0);

    return r.stdout;
  };

  o.start("6");
  assert.equal(prompt(o.wt("6")), "", "nothing waits");
  o.send("6", { text: "Ship $(it) now." });

  const { hookSpecificOutput: said } = JSON.parse(prompt(o.wt("6")));

  assert.equal(said.hookEventName, "UserPromptSubmit");
  assert.match(said.additionalContext, /1 message.*lth resume 6/);
  assert.doesNotMatch(said.additionalContext, /Ship/);
  assert.equal(prompt(o.repo), "", "the orchestrating session is not the task's");
  assert.notEqual(prompt(o.wt("6")), "", "still unread: the note marks nothing read");

  o.inbox("6");
  assert.equal(prompt(o.wt("6")), "", "read");
});
