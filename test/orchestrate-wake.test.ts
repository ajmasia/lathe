import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitingDir } from "../src/orchestrate-send.ts";
import { appendEvent } from "../src/task.ts";
import { startOf } from "../src/worktree-proc.ts";
import { orchestrator } from "./harness-orchestrate.ts";

const PANE = "%7";

/**
 * Task 6 opened in a window of the fake tmux, its pane's process this test's own, recorded as `lth work open` records
 * it. `status` writes what the agent says its session does; `pane` changes the pane as tmux lists it.
 */
function windowed(t: Parameters<typeof orchestrator>[0], started = startOf(process.pid)) {
  const o = orchestrator(t);
  const windows = join(o.home, "windows.txt");
  const sessions = join(o.home, ".claude", "sessions");

  process.env.FAKE_TMUX_WINDOWS = windows;
  t.after(() => delete process.env.FAKE_TMUX_WINDOWS);
  o.start("6");
  appendEvent(o.dir("6"), { event: "opened", launcher: "tmux", pid: process.pid, started });
  mkdirSync(sessions, { recursive: true });

  const pane = (pid = process.pid, mode = "0") => writeFileSync(windows, `@1\tlth-6\t${o.wt("6")}\t${PANE}\t${pid}\t${mode}\n`);
  const status = (value: string, procStart = startOf(process.pid)) =>
    writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, procStart, status: value }));
  const typed = () => (existsSync(o.tmuxLog) ? readFileSync(o.tmuxLog, "utf8") : "").split("\n").filter((l) => l.startsWith("send-keys"));

  pane();

  return { ...o, pane, status, typed };
}

test("an answer to a window session idle at its prompt is typed into its own pane, and the answer says so", (t) => {
  const o = windowed(t);

  o.status("idle");

  const r = o.send("6", { text: "Ship $(it) now." });

  assert.equal(r.data.delivered, true, JSON.stringify(r.data));
  assert.match(r.data.detail, /window lth-6.*lth resume 6/);

  const typed = o.typed();

  assert.equal(typed.length, 2);
  assert.match(typed[0]!, new RegExp(`^send-keys -t ${PANE} -l -- .*lth resume 6`));
  assert.equal(typed[1], `send-keys -t ${PANE} Enter`);
  assert.doesNotMatch(typed.join("\n"), /Ship/, "the same line every time, never the message's text");
});

test("nothing is typed into a window whose session waits, works or cannot be told", (t) => {
  const o = windowed(t);

  const left = (why: string) => {
    const r = o.send("6", { text: "yes" });

    assert.equal(r.data.delivered, false, why);
    assert.match(r.data.detail, /^left in the inbox/);
    assert.deepEqual(o.typed(), [], why);
  };

  left("the agent says nothing of its session");

  for (const s of ["busy", "shell", "waiting"]) {
    o.status(s);
    left(s);
  }

  o.status("idle", "1");
  left("said by an earlier process with the same pid");

  o.status("idle");
  o.pane(process.pid, "1");
  left("the user scrolls in the pane: keys would go to tmux");

  o.pane();
  mkdirSync(waitingDir(o.dir("6")), { recursive: true });
  writeFileSync(join(waitingDir(o.dir("6")), "1"), JSON.stringify({ pid: process.pid, until: Date.now() + 60000 }));
  assert.equal(o.send("6", { text: "yes" }).data.delivered, true, "its wait reads it");
  assert.deepEqual(o.typed(), []);
});

test("nothing is typed into a window lathe did not open for the task, whatever its name and folder", (t) => {
  const o = windowed(t);

  o.status("idle");
  o.pane(process.ppid);
  assert.equal(o.send("6", { text: "yes" }).data.delivered, false, "another process in the pane");
  assert.deepEqual(o.typed(), []);
});

test("nothing is typed when the pid lathe recorded is another process's now", (t) => {
  const o = windowed(t, "1");

  o.status("idle");
  assert.equal(o.send("6", { text: "yes" }).data.delivered, false);
  assert.deepEqual(o.typed(), []);
});
