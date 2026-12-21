import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergedTask, readState, taskDir, taskFiles } from "../src/task.ts";
import { dropTask } from "../src/work.ts";
import { call, REPO_ID } from "./harness.ts";
import { git } from "./helpers.ts";
import { setup } from "./harness-tasks.ts";

/** #165: a task given up, and a split parent's task beside a start. */

test("a split parent's task does not stop a start for sharing an area (#165)", (t) => {
  const { mem, start } = setup(t);

  start("6", { worktree: true });
  mem.hub.setParent("8", "6");

  const beside = start("7", { worktree: true });

  assert.equal(beside.code, 0, JSON.stringify(beside));
});

test("lth work drop previews, then with its hash moves the task to done with its reason, removes its worktree and an empty branch, and leaves the issue open", (t) => {
  const { env, repo, mem, start } = setup(t);

  start("6", { worktree: true });

  const { worktree, branch } = readState(taskDir(REPO_ID, "6"))!;
  const preview = call(() => dropTask(repo, "6", "superseded by #9"));

  assert.equal(preview.code, 3);
  assert.equal(preview.data.reason, "superseded by #9");
  assert.equal(readState(taskDir(REPO_ID, "6"))!.state, "new", "nothing changes before the OK");
  assert.equal(call(() => dropTask(repo, "6", "superseded by #9", "0".repeat(64))).code, 3, "another hash is refused");

  const dropped = call(() => dropTask(repo, "6", "superseded by #9", preview.data.hash));

  assert.equal(dropped.code, 0, JSON.stringify(dropped));
  assert.equal(readState(taskDir(REPO_ID, "6"))!.state, "done");
  assert.match(readFileSync(taskFiles(taskDir(REPO_ID, "6")).events, "utf8"), /"event":"dropped","reason":"superseded by #9"/);
  assert.equal(mergedTask(taskDir(REPO_ID, "6")), false, "a dropped task never counts as merged");
  assert.ok(worktree && !existsSync(worktree), "its worktree is gone");
  assert.equal(dropped.data.branch, "deleted");
  assert.equal(git(repo, env, "branch", "--list", branch), "");
  assert.deepEqual(mem.closed, [], "the issue is the user's to close");
});

test("a dropped task's branch with commits of its own, or checked out, is kept and said", (t) => {
  const { env, repo, start } = setup(t);

  start("6");
  writeFileSync(join(repo, "w.txt"), "w\n");
  git(repo, env, "add", "w.txt");
  git(repo, env, "commit", "-q", "-m", "feat(core): w");

  const here = call(() => dropTask(repo, "6", "not needed"));
  const kept = call(() => dropTask(repo, "6", "not needed", here.data.hash));

  assert.match(kept.data.branch, /^kept: it is checked out here/);

  start("7");
  git(repo, env, "switch", "-q", "main");

  const own = call(() => dropTask(repo, "7", "later"));

  assert.equal(call(() => dropTask(repo, "7", "later", own.data.hash)).data.branch, "deleted", "no commits of its own");

  // 6's branch has a commit: off it, still kept.
  const six = readState(taskDir(REPO_ID, "6"))!.branch;

  assert.match(git(repo, env, "branch", "--list", six), /6/);
});
