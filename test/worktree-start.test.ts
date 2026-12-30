import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { board } from "../src/status.ts";
import { readState, taskDir, taskFiles, writeState } from "../src/task.ts";
import { REPO_ID } from "./harness.ts";
import { git } from "./helpers.ts";
import { setup } from "./harness-tasks.ts";

test("a task starts in its own worktree outside the repo, prepared and given its port, and the checkout stays where it was", (t) => {
  const { env, repo, worktrees, config, start } = setup(t);

  config("worktree.setup", "echo $PORT > port.txt");
  config("worktree.port_base", "4000");

  const r = start("6", { worktree: true });
  const path = join(worktrees, "feat", "6-task-6");

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.task.worktree, path);
  assert.equal(r.data.task.port, 4001);
  assert.equal(git(path, env, "branch", "--show-current"), "feat/6-task-6");
  assert.equal(readFileSync(join(path, "port.txt"), "utf8"), "4001\n");
  assert.equal(git(repo, env, "branch", "--show-current"), "main");
  assert.equal(git(repo, env, "status", "--porcelain", "--ignored"), "", "nothing in the repo");
  assert.equal(start("8", { worktree: true }).data.task.port, 4002);
});

test("a worktree's setup is reported with its log, kept with the task: a success, and a failure that leaves the worktree", (t) => {
  const { env, repo, worktrees, config, start } = setup(t);
  const logOf = (n: string) => join(taskDir(REPO_ID, n), "setup.log");
  const installs = "echo installed; echo a notice >&2";
  const fails = "echo no such package >&2; exit 4";

  config("worktree.setup", installs);

  const fine = start("6", { worktree: true });

  assert.equal(fine.code, 0, JSON.stringify(fine));
  assert.deepEqual(fine.data.setup, { command: installs, ok: true, exit: 0, timedOut: false, log: logOf("6") });
  assert.equal(fine.data.warning, undefined);
  assert.equal(readFileSync(logOf("6"), "utf8"), "installed\na notice\n");
  assert.equal(statSync(logOf("6")).mode & 0o777, 0o600);
  assert.match(readFileSync(taskFiles(taskDir(REPO_ID, "6")).events, "utf8"), /"event":"setup"/);
  assert.equal(start("6", { worktree: true }).data.setup, undefined, "a worktree already there is not prepared again");

  config("worktree.setup", fails);

  // The same on a start again into a worktree.
  start("8");
  git(repo, env, "switch", "-q", "main");

  const failed = start("8", { worktree: true });

  assert.equal(failed.code, 0, JSON.stringify(failed));
  assert.equal(failed.data.branch, "worktree");
  assert.deepEqual(failed.data.setup, { command: fails, ok: false, exit: 4, timedOut: false, log: logOf("8") });
  assert.match(failed.data.warning, /setup failed/);
  assert.equal(readFileSync(logOf("8"), "utf8"), "no such package\n");
  assert.ok(existsSync(join(worktrees, "feat", "8-task-8")));
});

test("a setup past worktree.setup_timeout is stopped with what it started, and said; the worktree stays", async (t) => {
  const { worktrees, config, start } = setup(t);
  const beat = join(worktrees, "feat", "6-task-6", "beat.txt");

  // What it starts in the background writes for some 10 s, far past the limit.
  config("worktree.setup", "echo begun; (for i in $(seq 100); do echo $i >> beat.txt; sleep 0.1; done) & wait");
  config("worktree.setup_timeout", "1");

  const r = start("6", { worktree: true });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.setup.ok, false);
  assert.equal(r.data.setup.timedOut, true);
  assert.match(r.data.warning, /worktree\.setup_timeout/, "names the setting to raise");
  assert.equal(readFileSync(r.data.setup.log, "utf8"), "begun\n", "what it printed before is kept");

  const written = readFileSync(beat, "utf8");

  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(readFileSync(beat, "utf8"), written, "the worktree stays, and nothing the setup started goes on in it");
});

test("without worktree.setup nothing runs in a new worktree, and nothing is reported", (t) => {
  const { env, worktrees, config, start } = setup(t);

  const check = (n: string) => {
    const r = start(n, { worktree: true });

    assert.equal(r.code, 0, JSON.stringify(r));
    assert.ok(!("setup" in r.data));
    assert.equal(r.data.warning, undefined);
    assert.ok(!existsSync(join(taskDir(REPO_ID, n), "setup.log")));
    assert.doesNotMatch(readFileSync(taskFiles(taskDir(REPO_ID, n)).events, "utf8"), /"event":"setup"/);
    assert.equal(git(join(worktrees, "feat", `${n}-task-${n}`), env, "status", "--porcelain", "--ignored"), "");
  };

  check("6");
  config("worktree.setup", "  ");
  check("8");
});

test("past the limit of tasks with a worktree, another is refused, naming them, also for a task started without one", (t) => {
  const { env, repo, config, start } = setup(t);

  config("tasks.max", "1");
  start("6", { worktree: true });

  const r = start("8", { worktree: true });

  assert.equal(r.code, 3);
  assert.match(r.error ?? "", /limit is 1\): 6/);

  start("8");
  git(repo, env, "switch", "-q", "main");
  assert.equal(start("8", { worktree: true }).code, 3, "the limit holds when a started task asks for a worktree");
});

test("starting a task that shares an area with an open one stops before making anything, proposing to stack or to go apart", (t) => {
  const { worktrees, start } = setup(t);

  start("6", { worktree: true });

  const near = start("7", { worktree: true });

  assert.equal(near.code, 3);
  assert.deepEqual(near.data.near, ["6"]);
  assert.match(near.hint ?? "", /--after <issue>.*--apart --worktree/);
  assert.ok(!existsSync(taskDir(REPO_ID, "7")), "no task made");
  assert.ok(!existsSync(join(worktrees, "feat", "7-task-7")), "no worktree made");

  const stacked = start("7", { worktree: true, after: "6" });

  assert.equal(stacked.code, 0, JSON.stringify(stacked));
  assert.equal(stacked.data.task.base, "feat/6-task-6");
  assert.equal(start("8", { worktree: true }).code, 0, "another area goes ahead");
});

test("starting a task with an open blocker stops before making anything, proposing to stack on one with a task, or to go apart", (t) => {
  const { mem, start } = setup(t);

  start("6", { worktree: true });
  mem.hub.block("8", "6", false);
  mem.hub.block("8", "7", false);

  const blocked = start("8", { worktree: true });

  assert.equal(blocked.code, 3);
  assert.deepEqual(blocked.data.blockers, [
    { id: "6", branch: "feat/6-task-6" },
    { id: "7", branch: null },
  ]);
  assert.match(blocked.hint ?? "", /--after 6/);
  assert.match(blocked.hint ?? "", /finish 7 first/);
  assert.match(blocked.hint ?? "", /--apart --worktree/);
  assert.ok(!existsSync(taskDir(REPO_ID, "8")), "no task made");

  // Stacked on one, the others still block it.
  const still = start("8", { worktree: true, after: "6" });

  assert.equal(still.code, 3);
  assert.deepEqual(still.data.blockers, [{ id: "7", branch: null }]);
  assert.match(still.hint ?? "", /lth work start 8 --after 6 --apart --worktree/, "started apart, it stays stacked on 6");

  mem.store.get("7")!.state = "closed";

  const stacked = start("8", { worktree: true, after: "6" });

  assert.equal(stacked.code, 0, JSON.stringify(stacked));
  assert.equal(stacked.data.task.base, "feat/6-task-6");
});

test("a blocker whose task is done is merged: it no longer stops a start, though its issue is still open", (t) => {
  const { mem, start } = setup(t);

  start("6", { worktree: true });
  mem.hub.block("7", "6", false);

  const state = readState(taskDir(REPO_ID, "6"))!;

  writeState(taskDir(REPO_ID, "6"), { ...state, state: "done" });

  // Moved to done by hand, it is not merged: it still stops the start (S3-1).
  assert.equal(start("7", { worktree: true }).code, 3);

  appendFileSync(taskFiles(taskDir(REPO_ID, "6")).events, JSON.stringify({ event: "closed", issue: "already" }) + "\n");

  const started = start("7", { worktree: true });

  assert.equal(started.code, 0, JSON.stringify(started));
});

test("stacked on a task, a start is not stopped by the tasks under it in its stack (C3-1)", (t) => {
  const { mem, start } = setup(t);

  start("6", { worktree: true });
  assert.equal(start("7", { worktree: true, after: "6" }).code, 0);
  mem.hub.block("8", "6", false);
  mem.hub.block("8", "7", false);

  const stacked = start("8", { worktree: true, after: "7" });

  assert.equal(stacked.code, 0, JSON.stringify(stacked));
  assert.equal(stacked.data.task.base, "feat/7-task-7");
});

test("a task started apart starts with its open blockers named in a warning", (t) => {
  const { mem, start } = setup(t);

  start("6", { worktree: true });
  mem.hub.block("7", "8", false);

  const r = start("7", { worktree: true, apart: true });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.match(r.data.warning ?? "", /open issues block it \(8\)/);
});

test("a closed blocker blocks nothing", (t) => {
  const { mem, start } = setup(t);

  mem.hub.block("8", "7", false);
  mem.store.get("7")!.state = "closed";

  assert.equal(start("8").code, 0);
});

test("blockers that cannot be read are a warning, and the task starts", (t) => {
  const { mem, start } = setup(t);
  const hub = mem.hub as { relations: (id: string) => unknown };

  hub.relations = () => {
    throw new Error("tool:x does not know issue.relations");
  };

  const r = start("8");

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.match(r.data.warning ?? "", /blockers.*issue\.relations/);
});

test("lth status shows each active task's open blockers, and reads none for a done task or locally", (t) => {
  const { mem, start, status, toDone } = setup(t);

  start("6");
  start("8", { apart: true });
  mem.hub.block("6", "7", false);
  toDone("8");
  mem.hub.block("8", "7", false);

  const rows = status().data.tasks as { issue: string; blockers: string[] | null }[];

  assert.deepEqual(
    rows.map((r) => [r.issue, r.blockers]),
    [
      ["6", ["7"]],
      ["8", null],
    ],
  );
  assert.ok((status(true).data.tasks as { blockers: unknown }[]).every((r) => r.blockers === null));

  // A tracker that cannot be reached leaves the board as it is, and says so.
  const unreachable = board(mem.hub, REPO_ID, () => {
    throw new Error("this repo has no tracker set");
  });

  assert.equal(unreachable.tasks.length, 2);
  assert.match(unreachable.warnings.join(" "), /no tracker set/);
});

test("apart starts a task that shares an area, as asked", (t) => {
  const { start } = setup(t);

  start("6", { worktree: true });

  const r = start("7", { worktree: true, apart: true });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.task.base, "main");
});

test("a worktree that cannot be made leaves the work file, and starting again builds the worktree", (t) => {
  const { worktrees, start } = setup(t);

  mkdirSync(worktrees, { recursive: true });
  writeFileSync(join(worktrees, "feat"), "in the way");

  // lth answers an error it did not foresee with exit 1; in-process it is the error itself.
  assert.throws(() => start("6", { worktree: true }), /EEXIST/);
  assert.match(readFileSync(join(taskDir(REPO_ID, "6"), "work.md"), "utf8"), /- \[ \] It works\./);

  rmSync(join(worktrees, "feat"));

  const again = start("6", { worktree: true });

  assert.equal(again.code, 0, JSON.stringify(again));
  assert.ok(existsSync(join(worktrees, "feat", "6-task-6")));
});

test("a done task is not started again, and its removed worktree is not built anew", (t) => {
  const { worktrees, start, remove, toDone } = setup(t);

  start("6", { worktree: true });
  toDone("6");
  remove("6");

  const r = start("6");

  assert.equal(r.code, 3);
  assert.equal(r.data, undefined, "nothing started");
  assert.ok(!existsSync(join(worktrees, "feat", "6-task-6")));
});

test("a worktree deleted by hand is built again", (t) => {
  const { worktrees, start } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");

  start("6", { worktree: true });
  rmSync(path, { recursive: true, force: true });

  const r = start("6");

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.ok(existsSync(path));
});

test("a task that holds a port keeps it when its worktree is made again", (t) => {
  const { config, start } = setup(t);

  config("worktree.port_base", "4000");
  start("6", { worktree: true });

  // As lth env up gives it to a task with none.
  writeState(taskDir(REPO_ID, "6"), { ...readState(taskDir(REPO_ID, "6"))!, port: 4005 });
  rmSync(readState(taskDir(REPO_ID, "6"))!.worktree!, { recursive: true, force: true });

  assert.equal(start("6").code, 0);
  assert.equal(readState(taskDir(REPO_ID, "6"))!.port, 4005);
});

test("a task whose branch is checked out in the main checkout is told how to move it into a worktree", (t) => {
  const { start } = setup(t);

  start("6");

  const r = start("6", { worktree: true });

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.match(r.hint ?? "", /switch that checkout off feat\/6-task-6 first/);
});
