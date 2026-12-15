import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

const ISSUE = (n: number, area: string) => ({
  number: n,
  title: `Task ${n}`,
  state: "open",
  user: "jroe",
  body: "## Criteria\n- [ ] It works.",
  labels: ["type/feature", area],
  comments: [],
});

/**
 * A repo with a GitHub origin whose pushes and fetches stay local, three issues, a fake tmux that
 * records what it was asked, and the agent's stand-in: nothing opens in the user's own tmux.
 */
function setup(t: T) {
  const home = tempDir(t);
  const state = { ...ghState(1), visibility: { "owner/repo": "private" } } as ReturnType<typeof ghState> & Record<string, unknown>;

  state.issues = {
    "owner/repo#6": ISSUE(6, "area/forge"),
    "owner/repo#7": ISSUE(7, "area/forge"),
    "owner/repo#8": ISSUE(8, "area/core"),
  } as never;

  const s = standIns(t, state);
  const bin = join(home, "bin");
  const tmuxLog = join(home, "tmux.log");

  mkdirSync(bin);
  writeFileSync(join(bin, "tmux"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${tmuxLog}'\n`, { mode: 0o755 });

  const env = {
    ...withStandIns(isolatedEnv(home), s),
    PATH: `${bin}:${s.bin}:${process.env.PATH}`,
    GIT_SSH_COMMAND: "false",
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    FAKE_AGENT_LOG: join(home, "agent.log"),
  };
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");

  lth(repo, env, "config", "set", "git.base", "main");

  const worktrees = join(home, ".local", "share", "lth", "worktrees", "github.com", "owner", "repo");
  const stateFile = s.stateFile;

  return { home, env, repo, worktrees, tmuxLog, stateFile };
}

test("a task starts in its own worktree outside the repo, prepared and given its port, and the checkout stays where it was", (t) => {
  const { env, repo, worktrees } = setup(t);

  lth(repo, env, "config", "set", "worktree.setup", "echo $PORT > port.txt");
  lth(repo, env, "config", "set", "worktree.port_base", "4000");

  const r = lth(repo, env, "work", "start", "6", "--worktree");
  const path = join(worktrees, "feat", "6-task-6");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.data.task.worktree, path);
  assert.equal(r.json.data.task.port, 4001);
  assert.equal(git(path, env, "branch", "--show-current"), "feat/6-task-6");
  assert.equal(readFileSync(join(path, "port.txt"), "utf8"), "4001\n");
  assert.equal(git(repo, env, "branch", "--show-current"), "main");
  assert.equal(git(repo, env, "status", "--porcelain", "--ignored"), "", "nothing in the repo");
  assert.equal(lth(repo, env, "work", "start", "8", "--worktree").json.data.task.port, 4002);
});

test("a failing setup leaves the worktree and says so", (t) => {
  const { env, repo, worktrees } = setup(t);

  lth(repo, env, "config", "set", "worktree.setup", "exit 4");

  const r = lth(repo, env, "work", "start", "6", "--worktree");

  assert.equal(r.code, 0);
  assert.match(r.json.data.warning, /setup failed/);
  assert.ok(existsSync(join(worktrees, "feat", "6-task-6")));
});

test("past the limit of tasks with a worktree, another is refused, naming them", (t) => {
  const { env, repo } = setup(t);

  lth(repo, env, "config", "set", "tasks.max", "1");
  lth(repo, env, "work", "start", "6", "--worktree");

  const r = lth(repo, env, "work", "start", "8", "--worktree");

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /limit is 1\): 6/);
});

test("starting a task that shares an area with an open one stops before making anything, proposing to stack or to go apart", (t) => {
  const { env, repo, worktrees, home } = setup(t);
  const tasks = join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "tasks");

  lth(repo, env, "work", "start", "6", "--worktree");

  const near = lth(repo, env, "work", "start", "7", "--worktree");

  assert.equal(near.code, 3);
  assert.deepEqual(near.json.data.near, ["6"]);
  assert.match(near.json.hint ?? "", /--after <issue>.*--apart --worktree/);
  assert.ok(!existsSync(join(tasks, "7")), "no task made");
  assert.ok(!existsSync(join(worktrees, "feat", "7-task-7")), "no worktree made");

  const stacked = lth(repo, env, "work", "start", "7", "--worktree", "--after", "6");

  assert.equal(stacked.code, 0, JSON.stringify(stacked.json));
  assert.equal(stacked.json.data.task.base, "feat/6-task-6");
  assert.equal(lth(repo, env, "work", "start", "8", "--worktree").code, 0, "another area goes ahead");
});

test("--apart starts a task that shares an area, as asked", (t) => {
  const { env, repo } = setup(t);

  lth(repo, env, "work", "start", "6", "--worktree");

  const r = lth(repo, env, "work", "start", "7", "--worktree", "--apart");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.data.task.base, "main");
});

test("lth work open starts the agent in a new tmux window in the worktree, ready to resume", (t) => {
  const { env, repo, worktrees, tmuxLog } = setup(t);

  lth(repo, env, "config", "set", "worktree.port_base", "4000");
  lth(repo, env, "work", "start", "6", "--worktree");

  const r = lth(repo, { ...env, TMUX: "/tmp/fake,1,0" }, "work", "open", "6");
  const call = readFileSync(tmuxLog, "utf8");

  assert.equal(r.json.data.launcher, "tmux");
  assert.match(call, new RegExp(`new-window -c ${join(worktrees, "feat", "6-task-6")} -n lth-6 -e PORT=4001`));
  assert.match(call, /claude -- 'lth resume 6'/);
});

test("outside tmux, lth work open prints the command", (t) => {
  const { env, repo, worktrees } = setup(t);

  lth(repo, env, "work", "start", "6", "--worktree");

  const r = lth(repo, env, "work", "open", "6");

  assert.equal(r.json.data.launcher, "print");
  assert.equal(r.json.data.command, `cd ${join(worktrees, "feat", "6-task-6")} && claude -- 'lth resume 6'`);
});

test("lth work open --launcher background runs a session with no one attached and keeps its output with the task", (t) => {
  const { env, repo, home } = setup(t);

  lth(repo, env, "work", "start", "6", "--worktree");

  const r = lth(repo, env, "work", "open", "6", "--launcher", "background");
  const log = join(home, "agent.log");
  const until = Date.now() + 5000;

  while (!existsSync(log) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);

  assert.equal(r.json.data.launcher, "background");
  assert.equal(r.json.data.log, join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "tasks", "6", "session.log"));
  assert.deepEqual(JSON.parse(readFileSync(log, "utf8").split("\n")[0]!), ["-p", "--", "lth resume 6"]);
});

test("a task without a worktree cannot be opened", (t) => {
  const { env, repo } = setup(t);

  lth(repo, env, "work", "start", "6");

  assert.equal(lth(repo, env, "work", "open", "6").code, 3);
});

test("lth status shows each task with its worktree, pull request, CI and whether it waits for the user", (t) => {
  const { env, repo, stateFile, worktrees } = setup(t);

  lth(repo, env, "work", "start", "6", "--worktree");
  lth(repo, env, "work", "start", "8", "--worktree");

  lth(repo, env, "judge", "criteria", "6");
  for (const s of ["aligned", "building", "built", "delivering", "in_review"]) lth(repo, env, "work", "move", "6", s);

  const state = JSON.parse(readFileSync(stateFile, "utf8"));

  state.pulls = {
    "owner/repo": [
      {
        number: 101,
        title: "t",
        body: "b",
        head: "feat/6-task-6",
        base: "main",
        sha: "e".repeat(40),
        state: "open",
        merged: false,
        draft: false,
        assignees: [],
      },
    ],
  };
  state.checkRuns = { ["e".repeat(40)]: [{ name: "test", status: "completed", conclusion: "success" }] };
  writeFileSync(stateFile, JSON.stringify(state));

  const r = lth(repo, env, "status");
  const [six, eight] = r.json.data.tasks;

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.deepEqual(
    { issue: six.issue, state: six.state, pr: six.pr?.number, ci: six.ci, waits: six.waits, worktree: six.worktree },
    {
      issue: "6",
      state: "in_review",
      pr: "101",
      ci: "green",
      waits: "the review and the merge",
      worktree: join(worktrees, "feat", "6-task-6"),
    },
  );
  assert.deepEqual({ issue: eight.issue, pr: eight.pr, waits: eight.waits }, { issue: "8", pr: null, waits: "the agreement on the task" });
  assert.equal(lth(repo, env, "status", "--local").json.data.tasks[0].pr, null);
});

test("lth work done removes a done task's worktree, and refuses one not done or with changes", (t) => {
  const { env, repo, worktrees } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");

  lth(repo, env, "work", "start", "6", "--worktree");

  assert.equal(lth(repo, env, "work", "done", "6").code, 3, "not done yet");

  lth(repo, env, "judge", "criteria", "6");
  for (const s of ["aligned", "building", "built", "delivering", "in_review", "done"]) lth(repo, env, "work", "move", "6", s);

  writeFileSync(join(path, "scratch.txt"), "x");

  const dirty = lth(repo, env, "work", "done", "6");

  assert.equal(dirty.code, 3);
  assert.match(dirty.json.error ?? "", /changes not committed/);

  git(path, env, "clean", "-fq");

  const r = lth(repo, env, "work", "done", "6");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.ok(!existsSync(path));
  assert.equal(r.json.data.branch, "deleted");
});

test("two tasks in worktrees, opened in tmux, shown by lth status, and cleaned up after closing", (t) => {
  const { env, repo, tmuxLog } = setup(t);
  const tmux = { ...env, TMUX: "/tmp/fake,1,0" };

  for (const n of ["6", "8"]) {
    lth(repo, env, "work", "start", n, "--worktree");
    lth(repo, tmux, "work", "open", n);
  }

  assert.equal(
    readFileSync(tmuxLog, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("new-window")).length,
    2,
  );
  assert.deepEqual(
    lth(repo, env, "status", "--local").json.data.tasks.map((r: { worktree: string | null }) => r.worktree !== null),
    [true, true],
  );

  for (const n of ["6", "8"]) {
    lth(repo, env, "judge", "criteria", n);
    for (const s of ["aligned", "building", "built", "delivering", "in_review", "done"]) lth(repo, env, "work", "move", n, s);

    assert.equal(lth(repo, env, "work", "done", n).code, 0);
  }

  assert.deepEqual(
    lth(repo, env, "status", "--local").json.data.tasks.map((r: { worktree: string | null }) => r.worktree),
    [null, null],
  );
});

test("a task started again into a worktree says when its setup fails", (t) => {
  const { env, repo } = setup(t);

  lth(repo, env, "work", "start", "6");
  git(repo, env, "switch", "-q", "main");
  lth(repo, env, "config", "set", "worktree.setup", "exit 4");

  const r = lth(repo, env, "work", "start", "6", "--worktree");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.data.branch, "worktree");
  assert.match(r.json.data.warning, /setup failed/);
});

test("a worktree that cannot be made leaves the work file, and starting again builds the worktree", (t) => {
  const { env, repo, worktrees, home } = setup(t);
  const work = join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "tasks", "6", "work.md");

  mkdirSync(worktrees, { recursive: true });
  writeFileSync(join(worktrees, "feat"), "in the way");

  assert.notEqual(lth(repo, env, "work", "start", "6", "--worktree").code, 0);
  assert.match(readFileSync(work, "utf8"), /- \[ \] It works\./);

  rmSync(join(worktrees, "feat"));

  const again = lth(repo, env, "work", "start", "6", "--worktree");

  assert.equal(again.code, 0, JSON.stringify(again.json));
  assert.ok(existsSync(join(worktrees, "feat", "6-task-6")));
});

test("the background launcher fails when the agent cannot be started", (t) => {
  const { env, repo, home } = setup(t);
  const bin = join(home, "onlygit");

  lth(repo, env, "work", "start", "6", "--worktree");
  mkdirSync(bin);
  symlinkSync(spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim(), join(bin, "git"));

  const r = lth(repo, { ...env, PATH: bin }, "work", "open", "6", "--launcher", "background");

  assert.equal(r.code, 1, JSON.stringify(r.json));
  assert.match(r.json.error ?? "", /could not be started/);
});

test("the limit holds when a task started without a worktree asks for one", (t) => {
  const { env, repo } = setup(t);

  lth(repo, env, "config", "set", "tasks.max", "1");
  lth(repo, env, "work", "start", "6", "--worktree");
  lth(repo, env, "work", "start", "8");
  git(repo, env, "switch", "-q", "main");

  assert.equal(lth(repo, env, "work", "start", "8", "--worktree").code, 3);
});

test("a done task is not started again, and its removed worktree is not built anew", (t) => {
  const { env, repo, worktrees } = setup(t);

  lth(repo, env, "work", "start", "6", "--worktree");

  lth(repo, env, "judge", "criteria", "6");
  for (const s of ["aligned", "building", "built", "delivering", "in_review", "done"]) lth(repo, env, "work", "move", "6", s);

  lth(repo, env, "work", "done", "6");

  const r = lth(repo, env, "work", "start", "6");

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /is done/);
  assert.ok(!existsSync(join(worktrees, "feat", "6-task-6")));
});

test("a worktree deleted by hand is built again", (t) => {
  const { env, repo, worktrees } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");

  lth(repo, env, "work", "start", "6", "--worktree");
  rmSync(path, { recursive: true, force: true });

  const r = lth(repo, env, "work", "start", "6");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.ok(existsSync(path));
});

test("lth work done run from inside the worktree still deletes the merged branch", (t) => {
  const { env, repo, worktrees } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");

  lth(repo, env, "work", "start", "6", "--worktree");

  lth(repo, env, "judge", "criteria", "6");
  for (const s of ["aligned", "building", "built", "delivering", "in_review", "done"]) lth(repo, env, "work", "move", "6", s);

  const r = lth(path, env, "work", "done", "6");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.data.branch, "deleted");
});

test("a task whose branch is checked out in the main checkout is told how to move it into a worktree", (t) => {
  const { env, repo } = setup(t);

  lth(repo, env, "work", "start", "6");

  const r = lth(repo, env, "work", "start", "6", "--worktree");

  assert.equal(r.code, 3, JSON.stringify(r.json));
  assert.match(r.json.hint ?? "", /switch that checkout off feat\/6-task-6 first/);
});
