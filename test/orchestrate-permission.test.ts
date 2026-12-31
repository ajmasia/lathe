import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitingDir } from "../src/orchestrate-send.ts";
import { board } from "../src/status.ts";
import { appendEvent, taskFiles } from "../src/task.ts";
import { reviewFile } from "../src/review.ts";
import { callsDir } from "../src/worktree-ask.ts";
import { startOf } from "../src/worktree-proc.ts";
import { REPO_ID } from "./harness.ts";
import { orchestrator } from "./harness-orchestrate.ts";

const CLI = join(import.meta.dirname, "..", "bin", "lth.js");

type T = Parameters<typeof orchestrator>[0];
type Input = Record<string, unknown>;

/**
 * Task 6 opened in a window of the fake tmux, its session this test's own process. `hook` runs one of lathe's hooks as
 * the agent does, with the input Claude Code 2.1.358 was seen to send, and checks it answers nothing.
 */
function windowed(t: T) {
  const o = orchestrator(t);
  const windows = join(o.home, "windows.txt");
  const transcript = join(o.home, "session.jsonl");

  process.env.FAKE_TMUX_WINDOWS = windows;
  t.after(() => delete process.env.FAKE_TMUX_WINDOWS);
  o.start("6");
  o.criteria("6");
  o.move("6", "aligned", "building");
  appendEvent(o.dir("6"), { event: "opened", launcher: "tmux", pid: process.pid, started: startOf(process.pid) });
  writeFileSync(windows, `@1\tlth-6\t${o.wt("6")}\t%7\t${process.pid}\t0\n`);
  writeFileSync(transcript, "");
  // The milestones and what waited before this test's prompt.
  o.wait();

  const hook = (kind: string, input: Input | string, pid = process.pid) => {
    const common = { cwd: o.wt("6"), session_id: "s1", transcript_path: transcript };
    const r = spawnSync(process.execPath, [CLI, "hook", kind], {
      env: { ...process.env, CLAUDE_PID: String(pid) },
      input: typeof input === "string" ? input : JSON.stringify({ ...common, ...input }),
      encoding: "utf8",
    });

    assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""], `${kind} decides nothing and says nothing`);
  };

  /** The agent at a prompt for `command`: its call, the request and, six seconds on, the notification. */
  const prompt = (command: string, id: string, more: Input = {}, pid = process.pid) => {
    const call = { tool_name: "Bash", tool_input: { command }, ...more };

    hook("pre-tool", { hook_event_name: "PreToolUse", tool_use_id: id, ...call }, pid);
    hook("permission-request", { hook_event_name: "PermissionRequest", ...call }, pid);
    // The agent writes its call down only about now.
    appendFileSync(more.agent_id ? own(String(more.agent_id)) : transcript, `{"type":"assistant","id":"${id}"}\n`);
    shown(pid, more.cwd ? { cwd: more.cwd } : {});
  };

  const shown = (pid = process.pid, more: Input = {}) =>
    hook(
      "notification",
      { hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission", ...more },
      pid,
    );

  const asks = () => o.waits().filter((w: { reason: string }) => w.reason === "permission");
  const row = () => board(undefined, REPO_ID).tasks.find((r) => r.issue === "6")!.waits;

  /** The transcript a subagent writes, beside the session's. */
  const own = (agent: string) => join(o.home, "session", "subagents", `agent-${agent}.jsonl`);
  const answer = (id: string) => appendFileSync(transcript, `{"toolUseId":"${id}"}\n`);

  mkdirSync(join(o.home, "session", "subagents"), { recursive: true });

  /** Whether what a prompt asked is still in the task's folder. */
  const kept = (what: string) =>
    readdirSync(callsDir(o.dir("6"))).some((f) => readFileSync(join(callsDir(o.dir("6")), f), "utf8").includes(what));

  return { ...o, windows, kept, transcript, own, answer, hook, prompt, shown, asks, row };
}

test("a session at a permission prompt waits for the user, with its window and what it asks; the notification names only task and window", (t) => {
  const o = windowed(t);

  o.prompt("touch /srv/private\n\u001b[2Jx", "toolu_1");
  assert.match(o.row() ?? "", /lth-6.*touch \/srv\/private/);

  const [ask, ...rest] = o.asks();

  assert.equal(rest.length, 0);
  assert.equal(ask.issue, "6");
  assert.equal(ask.where.window, "lth-6");
  assert.match(ask.detail, /Bash: touch \/srv\/private/);
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(ask.detail, /[\u0000-\u001f]/, "one line, no terminal codes");
  assert.match(o.notes(), /task 6 \(permission\) in window lth-6/);
  assert.doesNotMatch(o.notes(), /private/, "what it asks may hold a path or a command");
  assert.deepEqual(o.asks(), [], "said once");
  assert.match(o.row() ?? "", /lth-6/, "it still waits");
});

test("a prompt answered before the agent says it waits is never a wait", (t) => {
  const o = windowed(t);

  o.hook("pre-tool", { tool_use_id: "toolu_1", tool_name: "Bash", tool_input: { command: "ls" } });
  assert.doesNotMatch(readFileSync(join(callsDir(o.dir("6")), "main.json"), "utf8"), /ls/, "a call's text is kept only once it asks");
  o.hook("permission-request", { tool_name: "Bash", tool_input: { command: "ls" } });
  assert.deepEqual(o.asks(), []);
});

test("the wait ends once the prompt is answered, approved or denied, though no hook runs then", (t) => {
  const o = windowed(t);

  for (const line of ['{"type":"call-started","toolUseId":"ID"}', '{"type":"declined-call","call":{"id":"ID"}}']) {
    const id = `toolu_${line.length}`;

    o.prompt("touch x", id);
    assert.ok(o.row());
    appendFileSync(o.transcript, '{"type":"other"}\n');
    assert.ok(o.row(), "what else is written there answers nothing");
    appendFileSync(o.transcript, `${line.replace("ID", id)}\n`);
    assert.equal(o.row(), null, line);
  }

  // Asked again: a wait of its own, said again.
  o.asks();
  o.prompt("touch x", "toolu_9");
  assert.equal(o.asks().length, 1);
});

test("without the call's id the wait ends with the session's next call, turn or prompt", (t) => {
  const o = windowed(t);
  const ends: [string, Input][] = [
    ["pre-tool", { tool_use_id: "toolu_2", tool_name: "Read", tool_input: { file_path: "a.md" } }],
    ["stop", {}],
    ["prompt-submit", { prompt: "go on" }],
  ];

  for (const [kind, input] of ends) {
    o.hook("permission-request", { tool_name: "mcp__db__drop", tool_input: { table: "t" } });
    o.shown();
    assert.match(o.row() ?? "", /mcp__db__drop: \{"table":"t"\}/);
    o.hook(kind, input);
    assert.equal(o.row(), null, kind);
  }

  // A prompt no request came before (the sandbox's network): the agent's own words.
  o.shown();
  assert.match(o.row() ?? "", /needs your permission/);
});

test("a prompt answered at once is not taken for waiting when another prompt's notification comes", (t) => {
  const o = windowed(t);
  const call = { agent_id: "a1", tool_name: "Bash", tool_input: { command: "touch early" } };

  o.hook("pre-tool", { tool_use_id: "toolu_1", ...call });
  o.hook("permission-request", call);
  appendFileSync(o.own("a1"), '{"id":"toolu_1"}\n{"toolUseId":"toolu_1"}\n');

  // The subagent is done; the main thread asks for something else.
  o.prompt("touch late", "toolu_2");
  assert.deepEqual(
    o.asks().map((w: { detail: string }) => w.detail.replace(/.*Bash: /, "")),
    ["touch late"],
  );
  o.answer("toolu_2");
  assert.equal(o.row(), null);
});

test("a subagent's prompt with no id known ends once its own transcript goes on, not the session's", (t) => {
  const o = windowed(t);

  appendFileSync(o.own("a1"), '{"type":"assistant"}\n');
  o.hook("permission-request", { agent_id: "a1", tool_name: "WebFetch", tool_input: { url: "https://example.com" } });
  o.shown();
  assert.match(o.row() ?? "", /WebFetch: https:\/\/example\.com/);

  const later = new Date(Date.now() + 10_000);

  utimesSync(o.transcript, later, later);
  assert.ok(o.row(), "the rest of the session went on");
  utimesSync(o.own("a1"), later, later);
  assert.equal(o.row(), null);
});

test("a prompt answered after a long wait does not make its window quiet", (t) => {
  const o = windowed(t);

  o.prompt("touch x", "toolu_1");
  age(o, 21);
  o.answer("toolu_1");
  assert.equal(o.row(), null);
  assert.deepEqual(quiets(o), []);
});

test("a subagent's prompt still waits while the rest of the session works, and ends with its own next call", (t) => {
  const o = windowed(t);

  o.prompt("touch x", "toolu_1", { agent_id: "a1" });
  o.hook("stop", {});
  o.hook("prompt-submit", { prompt: "a subagent finished" });
  o.hook("pre-tool", { agent_id: "a2", tool_use_id: "toolu_2", tool_name: "Bash", tool_input: { command: "ls" } });
  assert.match(o.row() ?? "", /touch x/);

  o.hook("pre-tool", { agent_id: "a1", tool_use_id: "toolu_3", tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(o.row(), null);
});

test("only the task's own window session is noted: nothing outside its worktree, nor from another session in it", (t) => {
  const o = windowed(t);

  o.prompt("touch x", "toolu_1", { cwd: o.repo });
  o.prompt("touch x", "toolu_1", {}, process.ppid);
  o.hook("permission-request", "not json");
  o.hook("notification", "not json");
  assert.equal(existsSync(callsDir(o.dir("6"))), false);
  assert.equal(o.row(), null);

  // The session at the prompt ended: nothing waits there any more.
  o.prompt("touch x", "toolu_1");
  assert.ok(o.row());
  appendEvent(o.dir("6"), { event: "opened", launcher: "tmux", pid: 2 ** 22 + 7, started: "1" });
  assert.equal(o.row(), null);
});

test("what a prompt asked is deleted once it is answered, whether lathe is asked or the session goes on", (t) => {
  const o = windowed(t);

  o.prompt("curl secret-one", "toolu_1");
  assert.ok(o.kept("secret-one"));
  o.answer("toolu_1");
  o.row();
  assert.equal(o.kept("secret-one"), false);

  // A subagent's, which then ends with no other call: the main thread's next turn takes it away.
  o.prompt("curl secret-two", "toolu_2", { agent_id: "a1" });
  appendFileSync(o.own("a1"), '{"toolUseId":"toolu_2"}\n');
  o.hook("stop", {});
  assert.equal(o.kept("secret-two"), false);
});

test("a prompt of a tool the read hook does not judge, answered at once, is not shown by a later one", (t) => {
  const o = windowed(t);
  const call = { agent_id: "a1", tool_name: "mcp__db__drop", tool_input: { table: "early" } };

  o.hook("tool-call", { tool_use_id: "toolu_1", ...call });
  o.hook("permission-request", call);
  appendFileSync(o.own("a1"), '{"id":"toolu_1"}\n{"toolUseId":"toolu_1"}\n');
  o.prompt("touch late", "toolu_2");
  assert.deepEqual(
    o.asks().map((w: { detail: string }) => w.detail.replace(/.*prompt: /, "")),
    ["Bash: touch late"],
  );
});

/** Makes all the task knows of its session `minutes` older. */
function age(o: ReturnType<typeof windowed>, minutes: number): void {
  const old = new Date(Date.now() - minutes * 60_000);

  utimesSync(o.transcript, old, old);

  const file = taskFiles(o.dir("6")).events;
  const then = (s: string) => new Date(Date.parse(s) - minutes * 60_000);
  const lines = readFileSync(file, "utf8").trim().split("\n");

  writeFileSync(file, lines.map((l) => JSON.stringify({ ...JSON.parse(l), at: then(JSON.parse(l).at) })).join("\n") + "\n");

  if (!existsSync(callsDir(o.dir("6")))) return;

  for (const name of readdirSync(callsDir(o.dir("6")))) {
    const at = new Date(Date.now() - minutes * 60_000);

    utimesSync(join(callsDir(o.dir("6")), name), at, at);
  }
}

const quiets = (o: ReturnType<typeof windowed>) => o.waits().filter((w: { reason: string }) => w.reason === "quiet");

test("a window session with nothing new for 20 minutes is said once, with no message unread, and again after it worked", (t) => {
  const o = windowed(t);
  const call = { tool_use_id: "toolu_1", tool_name: "Bash", tool_input: { command: "ls" } };

  age(o, 19);
  assert.deepEqual(quiets(o), []);

  age(o, 2);
  o.hook("pre-tool", call);
  assert.deepEqual(quiets(o), [], "a call of its session is something new");

  age(o, 21);

  const [quiet] = quiets(o);

  assert.equal(quiet.where.window, "lth-6");
  assert.match(quiet.detail, /lth-6.*20 minutes/);
  assert.deepEqual(quiets(o), [], "said once");

  o.hook("pre-tool", call);
  age(o, 21);
  assert.equal(quiets(o).length, 1, "quiet again");
});

test("a quiet window is not said while the session waits for a message, or its task waits for something else", (t) => {
  const o = windowed(t);

  age(o, 21);
  mkdirSync(waitingDir(o.dir("6")), { recursive: true });
  writeFileSync(join(waitingDir(o.dir("6")), "1"), JSON.stringify({ pid: process.pid, until: Date.now() + 60_000 }));
  assert.deepEqual(quiets(o), []);
  writeFileSync(join(waitingDir(o.dir("6")), "1"), JSON.stringify({ pid: process.pid, until: 0 }));

  appendFileSync(taskFiles(o.dir("6")).work, "\n## Decisions\n\n- [blocking] Which one?\n");
  assert.deepEqual(
    o.waits().map((w: { reason: string }) => w.reason),
    ["decision"],
  );
});

test("a session that works only with tools the read hook does not judge is not quiet", (t) => {
  const o = windowed(t);

  age(o, 21);
  o.hook("tool-call", { tool_use_id: "toolu_1", tool_name: "WebFetch", tool_input: { url: "https://example.com" } });
  assert.deepEqual(quiets(o), []);
});

test("a window is not quiet while a decision its review raised waits for the user", (t) => {
  const o = windowed(t);
  const decision = { id: "C1-1", title: "who may read it", severity: "should-fix", kind: "decision" };

  writeFileSync(reviewFile(o.dir("6"), "code"), JSON.stringify({ lens: "code", round: 1, findings: [decision] }));
  age(o, 21);
  assert.deepEqual(
    o.waits().map((w: { reason: string }) => w.reason),
    ["decision"],
  );
  assert.equal(o.row(), null);
});

test("a window that is gone is said to be gone, with how to open it again, not quiet", (t) => {
  const o = windowed(t);

  writeFileSync(o.windows, "");
  assert.deepEqual(o.waits(), [], "it may be opened again at once");
  age(o, 21);

  const waits = o.waits();

  assert.deepEqual(
    waits.map((w: { reason: string }) => w.reason),
    ["gone"],
  );
  assert.match(waits[0].detail, /gone.*lth work open 6/);
  assert.match(o.row() ?? "", /lth work open 6/);
});
