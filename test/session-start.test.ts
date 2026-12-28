import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAP, sessionContext } from "../src/session-start.ts";
import { isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { orchestrator } from "./harness-orchestrate.ts";

const cli = join(import.meta.dirname, "..", "bin", "lth.js");

/** Runs `lth hook session-start` with `input` on stdin. */
const hook = (env: NodeJS.ProcessEnv, input: string) =>
  spawnSync(process.execPath, [cli, "hook", "session-start"], { env, input, encoding: "utf8" });

test("a session starting in a task's worktree is told its state, criteria, next step and open decisions", (t) => {
  const o = orchestrator(t);

  o.start("6");

  const context = sessionContext(o.wt("6"));

  assert.ok(context, "a task's worktree gets context");
  assert.match(context, /task #6/);
  assert.match(context, /in state new/);
  assert.match(context, /Next: /);
  assert.match(context, /For the detail: lth resume 6$/);
  assert.equal(sessionContext(o.repo), undefined, "the main checkout on main gets nothing");
});

test("the inbox goes into the context and is read; a long one is cut to the cap with the pointer kept", (t) => {
  const o = orchestrator(t);

  o.start("6");
  o.open("6", "tmux");
  o.send("6", { text: "Ship to the team first.\n" });

  assert.match(
    sessionContext(o.wt("6")) ?? "",
    /Inbox, from the orchestrating session \(1, now read\):\n- answer: Ship to the team first\./,
  );
  assert.equal(o.inbox("6").code, 3, "read: lth work wait does not give it again");

  o.send("6", { text: `${"word ".repeat(2000)}\n` });

  const long = sessionContext(o.wt("6")) ?? "";

  assert.ok(Buffer.byteLength(long) <= CAP, `${Buffer.byteLength(long)} bytes`);
  assert.match(long, /…\(cut\)\n\nFor the detail: lth resume 6$/);
});

test("open decisions are the work file's blocking and queued lines, not the answered ones", (t) => {
  const o = orchestrator(t);

  o.start("6");

  const work = JSON.parse(spawnSync(process.execPath, [cli, "resume", "6"], { cwd: o.repo, encoding: "utf8" }).stdout).data.files.work;

  appendFileSync(
    work,
    "\n## Decisions\n\n- [blocking] Which team? — Proposal: mine\n- [answered] Old one\n- [queue] Later? — Proposal: no\n",
  );

  const context = sessionContext(o.wt("6")) ?? "";

  assert.match(context, /Open decisions:\n- \[blocking\] Which team\? — Proposal: mine\n- \[queue\] Later\? — Proposal: no/);
  assert.equal(context.includes("Old one"), false);
});

test("the hook answers in the agent's format in a task, and with nothing, exit 0, elsewhere or on any failure", (t) => {
  const o = orchestrator(t);

  o.start("6");

  const env = process.env;
  const inTask = hook(env, JSON.stringify({ hook_event_name: "SessionStart", source: "compact", cwd: o.wt("6") }));

  assert.equal(inTask.status, 0);
  assert.match(JSON.parse(inTask.stdout).hookSpecificOutput.additionalContext, /task #6/);

  for (const input of [JSON.stringify({ cwd: o.repo }), JSON.stringify({ cwd: tempDir(t) }), "not json", "", JSON.stringify({})]) {
    const r = hook(env, input);

    assert.equal(r.status, 0, input);
    assert.equal(r.stdout, "", input);
  }

  // A task whose state cannot be read is a failing resume: nothing, exit 0.
  writeFileSync(join(o.home, "garbage"), "");

  const broken = hook({ ...env, XDG_STATE_HOME: join(o.home, "garbage") }, JSON.stringify({ cwd: o.wt("6") }));

  assert.equal(broken.status, 0);
  assert.equal(broken.stdout, "");
});

test("install adds the session-start hook, uninstall removes it, and doctor asks the installed hook", (t) => {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const settings = join(home, ".claude", "settings.json");
  const mine = { hooks: [{ type: "command", command: "mine" }] };

  mkdirSync(join(home, ".claude"));
  writeFileSync(settings, JSON.stringify({ hooks: { SessionStart: [mine] } }));
  assert.equal(lth(repo, env, "install").code, 0);

  const starts = JSON.parse(readFileSync(settings, "utf8")).hooks.SessionStart;

  assert.equal(starts.length, 2);
  assert.deepEqual(starts[0], mine);
  assert.match(starts[1].hooks[0].command, /hook session-start/);
  assert.equal(starts[1].matcher, undefined, "every start: new, resumed, cleared and compacted");
  assert.equal(starts[1].hooks[0].onFailure, undefined, "it fails open");

  const note = () => lth(repo, env, "doctor").json.data.notes.find((c: { name: string }) => c.name === "session start");

  assert.equal(note().ok, true, note().detail);

  assert.equal(lth(repo, env, "uninstall").code, 0);
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")).hooks.SessionStart, [mine]);
  assert.equal(note().ok, false);
  assert.match(note().detail, /not installed/);
});
