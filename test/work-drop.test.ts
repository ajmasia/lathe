import { test } from "node:test";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergedTask, readState, taskDir, taskFiles, writeState } from "../src/task.ts";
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

test("a task with commits of its own still guards its area, though its issue has children (S6-1)", (t) => {
  const { env, mem, start } = setup(t);

  start("6", { worktree: true });
  mem.hub.setParent("8", "6");

  const { worktree } = readState(taskDir(REPO_ID, "6"))!;

  git(worktree!, env, "commit", "-q", "--allow-empty", "-m", "feat(core): real work");

  assert.equal(start("7", { worktree: true }).code, 3);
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

test("a dropped task's worktree branch with commits of its own is kept, even with an upstream git -d would take (C1-1)", (t) => {
  const { env, repo, start } = setup(t);

  start("6", { worktree: true });

  const { worktree, branch } = readState(taskDir(REPO_ID, "6"))!;

  writeFileSync(join(worktree!, "w.txt"), "w\n");
  git(worktree!, env, "add", "w.txt");
  git(worktree!, env, "commit", "-q", "-m", "feat(core): w");
  // As if pushed: an upstream holding the same commit.
  git(repo, env, "update-ref", `refs/remotes/origin/${branch}`, git(repo, env, "rev-parse", branch));
  git(repo, env, "branch", "-q", `--set-upstream-to=origin/${branch}`, branch);

  const preview = call(() => dropTask(repo, "6", "not needed"));
  const dropped = call(() => dropTask(repo, "6", "not needed", preview.data.hash));

  assert.equal(dropped.code, 0, JSON.stringify(dropped));
  assert.match(dropped.data.branch, /^kept: it has commits of its own \(1\)/);
  assert.match(git(repo, env, "branch", "--list", branch), /6/);
});

test("a worktree that cannot be removed leaves the task where it was, not dropped (C1-2)", (t) => {
  const { env, repo, start } = setup(t);

  start("6", { worktree: true });

  const { worktree } = readState(taskDir(REPO_ID, "6"))!;

  git(repo, env, "worktree", "lock", worktree!);

  const preview = call(() => dropTask(repo, "6", "not needed"));
  const failed = call(() => dropTask(repo, "6", "not needed", preview.data.hash));

  assert.equal(failed.code, 3);
  assert.match(
    failed.hint!,
    /^fix what it says, then drop it again: lth work drop '6' --reason 'not needed' --approve /,
    "the drop's own way on (C5-1)",
  );
  assert.equal(readState(taskDir(REPO_ID, "6"))!.state, "new");
  assert.doesNotMatch(readFileSync(taskFiles(taskDir(REPO_ID, "6")).events, "utf8"), /"event":"dropped"/);
  assert.equal(call(() => dropTask(repo, "6", "not needed")).code, 3, "it can be dropped again");
});

test("the drop's hint quotes the reason, so nothing in it runs in the shell (S1-1)", (t) => {
  const { repo, start } = setup(t);

  start("6");

  const preview = call(() => dropTask(repo, "6", "see $(touch x) and `id`"));

  assert.match(preview.hint!, /--reason 'see \$\(touch x\) and `id`' --approve/);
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

  // 6's branch has a commit and is not checked out: its own rule keeps it (C1-3).
  const six = readState(taskDir(REPO_ID, "6"))!.branch;

  start("8");
  git(repo, env, "switch", "-q", "main");
  writeState(taskDir(REPO_ID, "8"), { ...readState(taskDir(REPO_ID, "8"))!, branch: six });

  const again = call(() => dropTask(repo, "8", "later"));

  assert.match(call(() => dropTask(repo, "8", "later", again.data.hash)).data.branch, /^kept: it has commits of its own \(1\)/);
  assert.match(git(repo, env, "branch", "--list", six), /6/);
});

test("a dropped branch started from the forge's base, ahead of the local one, has no commits of its own and goes (C2-2)", (t) => {
  const { env, repo, start } = setup(t);

  // The forge's main is a commit ahead of the local one: a new branch starts from it.
  git(repo, env, "commit", "-q", "--allow-empty", "-m", "chore: ahead");
  git(repo, env, "update-ref", "refs/remotes/origin/main", git(repo, env, "rev-parse", "HEAD"));
  git(repo, env, "reset", "-q", "--hard", "HEAD~1");

  start("6", { worktree: true });

  const preview = call(() => dropTask(repo, "6", "not needed"));

  assert.equal(call(() => dropTask(repo, "6", "not needed", preview.data.hash)).data.branch, "deleted");
});

test("a dropped branch another open task stacks on is kept, naming it (C3-2)", (t) => {
  const { repo, start } = setup(t);

  start("6", { worktree: true });
  start("7", { worktree: true, after: "6" });

  const preview = call(() => dropTask(repo, "6", "not needed"));

  assert.equal(call(() => dropTask(repo, "6", "not needed", preview.data.hash)).data.branch, "kept: 7 stack on it");
});

test(
  "a drop refused for processes still running in the worktree points to its own --stop, and the task stays where it was (C4-1)",
  { skip: !existsSync("/proc/self") },
  (t) => {
    const { repo, start } = setup(t);

    start("6", { worktree: true });

    const { worktree } = readState(taskDir(REPO_ID, "6"))!;
    const left = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", cwd: worktree });

    t.after(() => {
      try {
        process.kill(left.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);

    const preview = call(() => dropTask(repo, "6", "not needed"));
    const refused = call(() => dropTask(repo, "6", "not needed", preview.data.hash));

    assert.equal(refused.code, 3);
    assert.match(
      refused.hint!,
      new RegExp(
        `^stop them, or with the user's OK stop the task's window session and this session's: lth work drop '6' --reason 'not needed' --approve ${preview.data.hash} --stop$`,
      ),
    );
    assert.equal(readState(taskDir(REPO_ID, "6"))!.state, "new");
  },
);

test("a drop refused for a window left open names the window to close, not a --stop that cannot help", (t) => {
  const { home, repo, start } = setup(t);

  start("6", { worktree: true });

  const { worktree } = readState(taskDir(REPO_ID, "6"))!;

  process.env.FAKE_TMUX_WINDOWS = join(home, "windows.txt");
  t.after(() => delete process.env.FAKE_TMUX_WINDOWS);
  writeFileSync(process.env.FAKE_TMUX_WINDOWS, `@1\tlth-6\t${worktree}\n@1\tlth-6\t${home}\n`);

  const preview = call(() => dropTask(repo, "6", "not needed"));
  const refused = call(() => dropTask(repo, "6", "not needed", preview.data.hash));

  assert.equal(refused.code, 3, JSON.stringify(refused));
  assert.match(refused.hint!, /close the tmux window lth-6, then .*lth work drop '6'/);
  assert.doesNotMatch(refused.hint!, /--stop/);
  assert.equal(readState(taskDir(REPO_ID, "6"))!.state, "new");
});
