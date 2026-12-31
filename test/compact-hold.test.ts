import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askOnce, clearHold, heldOf, holdCompaction } from "../src/compact-hold.ts";
import { holdPolicy } from "../src/compact.ts";
import { setValue, updateRepoConfig, updateUserConfig } from "../src/config.ts";
import { milestonesOf } from "../src/orchestrate-wait.ts";
import { moveTask, taskDir } from "../src/task.ts";
import { resumeTask, startTask } from "../src/work.ts";
import { call, REPO_ID } from "./harness.ts";
import { git } from "./helpers.ts";
import { orchestrator } from "./harness-orchestrate.ts";

const cli = join(import.meta.dirname, "..", "bin", "lth.js");

const user = (key: string, value: string) => updateUserConfig((doc) => setValue(doc, key, value));
const repo = (key: string, value: string) => updateRepoConfig(REPO_ID, (doc) => setValue(doc, key, value));

/** A task building in its own worktree, with a window of 400000 tokens set. */
function building(t: Parameters<typeof orchestrator>[0], issue = "6") {
  const o = orchestrator(t);

  o.start(issue);

  const dir = taskDir(REPO_ID, issue);

  moveTask(dir, "aligned");
  moveTask(dir, "building");
  user("compact.window", "400000");
  user("compact.hold_max", "700000");

  return { o, dir, cwd: o.wt(issue) };
}

const auto = (cwd: string, tokens?: number) => ({ cwd, auto: true, ...(tokens !== undefined ? { tokens } : {}), session: "s1" });

test("the ceiling must be above the window; without both, or below it, nothing is held", (t) => {
  const { cwd } = building(t);

  assert.deepEqual(holdPolicy(cwd), { mode: "ask", holdMax: 700000 });
  repo("compact.mid_task", "defer");
  assert.equal(holdPolicy(cwd).mode, "defer", "the repo's value over the user's");
  repo("compact.hold_max", "300000");
  assert.equal(holdPolicy(cwd).holdMax, 0, "not above the window: nothing is held");

  updateRepoConfig(REPO_ID, (doc) => doc.delete("compact"));
  updateUserConfig((doc) => doc.deleteIn(["compact", "hold_max"]));
  assert.equal(holdPolicy(cwd).holdMax, 0, "no ceiling set");
  assert.equal(holdCompaction(auto(cwd, 450000)), undefined, "it compacts");

  // A repo config lathe cannot read holds nothing.
  user("compact.hold_max", "700000");
  writeFileSync(
    join(process.env.XDG_CONFIG_HOME ?? join(process.env.HOME!, ".config"), "lathe", "repos", "github.com", "owner", "repo.yaml"),
    "a: [",
  );
  assert.throws(() => holdPolicy(cwd));
});

test("while a task builds, an automatic compaction under the ceiling is held; anything else goes ahead", (t) => {
  const { cwd, dir } = building(t);

  assert.equal(holdCompaction({ ...auto(cwd, 420000), auto: false }), undefined, "a manual compaction goes ahead");
  assert.equal(holdCompaction(auto(cwd, 710000)), undefined, "above the ceiling");
  assert.equal(holdCompaction(auto(cwd)), undefined, "a size it cannot read");
  assert.equal(heldOf(dir), undefined);

  // At the window, where Claude Code compacts: held.
  const message = holdCompaction(auto(cwd, 405000));

  assert.match(message ?? "", /lathe held the automatic compaction: task #6 is building/);
  assert.equal(heldOf(dir)?.tokens, 405000);
  assert.ok(
    milestonesOf(dir).some((m) => m.milestone === "compaction"),
    "lth status --wait says so",
  );
  assert.equal(call(() => resumeTask("6", cwd)).data.compaction.held, true);

  repo("compact.mid_task", "auto");
  assert.equal(holdCompaction(auto(cwd, 405000)), undefined, "auto lets it go");

  moveTask(dir, "built");
  repo("compact.mid_task", "defer");
  assert.equal(holdCompaction(auto(cwd, 405000)), undefined, "only while building");
});

test("a task session never asks; where the user is attached, ask asks once", (t) => {
  const { cwd } = building(t);

  holdCompaction(auto(cwd, 405000));
  assert.equal(heldOf(taskDir(REPO_ID, "6"))?.mode, "defer", "in its own worktree, ask is defer");
  assert.equal(askOnce(cwd, "s1"), undefined);

  // A task built without a worktree, in the main checkout: the user is there.
  const o = orchestrator(t);

  call(() => startTask(o.mem.hub, "7", o.repo, undefined, false));

  const dir = taskDir(REPO_ID, "7");

  moveTask(dir, "aligned");
  moveTask(dir, "building");
  user("compact.window", "400000");
  user("compact.hold_max", "700000");
  holdCompaction(auto(o.repo, 405000));
  assert.equal(heldOf(dir)?.mode, "ask");
  assert.equal(askOnce(o.repo, "other session"), undefined, "only the session that was held");
  assert.match(askOnce(o.repo, "s1") ?? "", /Ask the user once/);
  assert.equal(askOnce(o.repo, "s1"), undefined, "asked once per task");

  // Compacted, then held again in the same task: never asked again.
  clearHold(o.repo, "s1");
  holdCompaction(auto(o.repo, 410000));
  assert.equal(askOnce(o.repo, "s1"), undefined, "still asked, after a compaction and a later hold");

  // A task no longer building is never asked about.
  const o8 = orchestrator(t);

  call(() => startTask(o8.mem.hub, "7", o8.repo, undefined, false));

  const dir8 = taskDir(REPO_ID, "7");

  moveTask(dir8, "aligned");
  moveTask(dir8, "building");
  user("compact.window", "400000");
  user("compact.hold_max", "700000");
  holdCompaction(auto(o8.repo, 405000));
  moveTask(dir8, "built");
  assert.equal(askOnce(o8.repo, "s1"), undefined);
});

test("the hooks answer in the agent's format, fail open, and a compaction clears the hold", (t) => {
  const { o, cwd, dir } = building(t);
  const transcript = join(o.home, "transcript.jsonl");

  writeFileSync(
    transcript,
    [
      JSON.stringify({ type: "user", message: { content: "hi" } }),
      JSON.stringify({
        type: "assistant",
        message: { usage: { input_tokens: 1000, cache_read_input_tokens: 404000, output_tokens: 500 } },
      }),
      JSON.stringify({ type: "assistant", message: { model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0 } } }),
      "not json",
    ].join("\n"),
  );

  const hook = (kind: string, input: unknown) =>
    spawnSync(process.execPath, [cli, "hook", kind], {
      input: typeof input === "string" ? input : JSON.stringify(input),
      encoding: "utf8",
    });

  const held = hook("pre-compact", { hook_event_name: "PreCompact", trigger: "auto", cwd, transcript_path: transcript, session_id: "s1" });

  assert.equal(held.status, 2);
  assert.match(held.stderr, /held the automatic compaction/);
  assert.equal(heldOf(dir)?.tokens, 405500, "an API error's zero usage is skipped");

  for (const input of [
    "not json",
    {},
    { cwd, trigger: "auto", transcript_path: join(o.home, "missing") },
    { cwd, trigger: "manual", transcript_path: transcript },
  ]) {
    const r = hook("pre-compact", input);

    assert.equal(r.status, 0, JSON.stringify(input));
  }

  assert.equal(hook("stop", "not json").status, 0);
  assert.equal(hook("stop", { cwd, session_id: "s1", stop_hook_active: true }).stdout, "");

  // Compacted off the task's branch, in the same session: the hold is over too.
  hook("session-start", { hook_event_name: "SessionStart", source: "compact", cwd: o.repo, session_id: "s1" });
  assert.equal(existsSync(join(dir, "compact-held.json")), false, "compacted: the hold is over");
  git(cwd, process.env, "status");
});

test("install adds the compaction hooks and uninstall removes them; doctor says when no window is set", (t) => {
  const o = orchestrator(t);
  const settings = join(o.home, ".claude", "settings.json");
  const run = (...args: string[]) => JSON.parse(spawnSync(process.execPath, [cli, ...args], { cwd: o.repo, encoding: "utf8" }).stdout);
  const note = () => run("doctor").data.notes.find((c: { name: string }) => c.name === "compaction hold");

  const theirs = { hooks: [{ type: "command", command: "~/bin/notify-hook stop" }] };

  mkdirSync(join(o.home, ".claude"), { recursive: true });
  writeFileSync(settings, JSON.stringify({ hooks: { Stop: [theirs] } }));
  run("install");

  const hooks = JSON.parse(readFileSync(settings, "utf8")).hooks;

  assert.deepEqual(hooks.Stop[0], theirs, "another tool's stop hook is not lathe's");

  assert.equal(hooks.PreCompact.at(-1).matcher, "auto");
  assert.match(hooks.PreCompact.at(-1).hooks[0].command, /hook pre-compact/);
  assert.match(hooks.Stop.at(-1).hooks[0].command, /hook stop/);
  assert.match(hooks.UserPromptSubmit.at(-1).hooks[0].command, /hook prompt-submit/);
  assert.match(hooks.PermissionRequest.at(-1).hooks[0].command, /hook permission-request/);
  assert.equal(hooks.Notification.at(-1).matcher, "permission_prompt");
  assert.match(hooks.Notification.at(-1).hooks[0].command, /hook notification/);
  assert.match(note().detail, /without both compact.window and compact.hold_max/);

  user("compact.window", "400000");
  user("compact.hold_max", "700000");
  assert.match(note().detail, /not in .* yet: run lth install/, "set in lathe, not yet in the agent's settings");
  run("install");
  assert.equal(note().ok, true, note().detail);
  assert.match(note().detail, /below the model's context limit/);
  repo("compact.mid_task", "auto");
  assert.match(note().detail, /is auto: an automatic compaction mid-task goes ahead/);

  run("uninstall");

  // lathe made the settings file, so uninstall takes it away with its hooks.
  const after = existsSync(settings) ? (JSON.parse(readFileSync(settings, "utf8")).hooks ?? {}) : {};

  assert.equal(after.PreCompact, undefined);
  assert.deepEqual(after.Stop, [theirs]);
});

test("a new context, started or cleared, has no compaction held; a resumed one keeps it", (t) => {
  const { cwd, dir } = building(t);
  const start = (source: string) =>
    spawnSync(process.execPath, [cli, "hook", "session-start"], {
      input: JSON.stringify({ source, cwd, session_id: "s2" }),
      encoding: "utf8",
    });

  holdCompaction(auto(cwd, 405000));
  start("resume");
  assert.ok(heldOf(dir), "a resumed conversation keeps it");
  start("startup");
  assert.equal(heldOf(dir), undefined, "a new session has a new context");
});
