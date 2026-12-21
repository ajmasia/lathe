import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter } from "../src/agent/adapter.ts";
import { claude } from "../src/agent/claude.ts";
import { setValue, updateRepoConfig, updateUserConfig } from "../src/config.ts";
import type { RawIssue } from "../src/contract.ts";
import { checkCriteria } from "../src/judge.ts";
import { done } from "../src/output.ts";
import { board } from "../src/status.ts";
import { readState, taskDir, taskFiles, writeState } from "../src/task.ts";
import { moveCommand, startTask } from "../src/work.ts";
import { alive, leftHint, openTask, removeWorktree, sessionNote, type Launcher } from "../src/worktree.ts";
import { ask, call, memHub, REPO_ID, useHome } from "./harness.ts";
import { git, isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

const FAKE_AGENT = join(import.meta.dirname, "fixtures", "fake-agent.ts");
const TO_DONE = ["aligned", "building", "built", "delivering", "in_review", "done"];

const issue = (n: number, area: string): RawIssue => ({
  id: String(n),
  title: `Task ${n}`,
  url: `https://github.com/owner/repo/issues/${n}`,
  state: "open",
  author: "jroe",
  labels: ["type/feature", area],
  body: "## Criteria\n- [ ] It works.",
  comments: [],
});

/** A folder with a fake tmux that records what it was asked, and the agent's stand-in as `claude`. */
function fakeBin(t: T) {
  const bin = join(tempDir(t), "bin");
  const tmuxLog = join(bin, "..", "tmux.log");

  mkdirSync(bin);
  // `list-panes` answers the panes in FAKE_TMUX_WINDOWS, as tmux prints them, when the file is there.
  writeFileSync(
    join(bin, "tmux"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${tmuxLog}'\n[ -n "$FAKE_TMUX_DOWN" ] && exit 1\nif [ "$1" = list-panes ] && [ -f "$FAKE_TMUX_WINDOWS" ]; then cat "$FAKE_TMUX_WINDOWS"; fi\nif [ "$1" = display-message ]; then echo "$FAKE_TMUX_SELF"; fi\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGENT}" "$@"\n`, { mode: 0o755 });

  return { bin, tmuxLog };
}

/**
 * In-process: a repo with a GitHub origin, three issues (6 and 7 share an area) in an in-memory tracker,
 * a fake tmux and the agent's stand-in first on PATH: nothing opens in the user's own tmux.
 */
function setup(t: T) {
  const { bin, tmuxLog } = fakeBin(t);
  const { home, env } = useHome(t, { PATH: `${bin}:${process.env.PATH}` });
  const mem = memHub([issue(6, "area/forge"), issue(7, "area/forge"), issue(8, "area/core")]);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const worktrees = join(home, ".local", "share", "lth", "worktrees", "github.com", "owner", "repo");
  const config = (key: string, value: string) => updateRepoConfig(REPO_ID, (doc) => setValue(doc, key, value));

  process.env.FAKE_AGENT_LOG = join(home, "agent.log");
  config("git.base", "main");

  const start = (n: string, opts: { worktree?: boolean; after?: string; apart?: boolean } = {}) =>
    call(() => startTask(mem.hub, n, repo, opts.after, opts.worktree === true, opts.apart === true));
  const open = (n: string, launcher?: Launcher) => call(() => done(openTask(claude, REPO_ID, n, launcher)));
  const remove = (n: string, cwd = repo) => call(() => done(removeWorktree(cwd, REPO_ID, n)));
  const status = (local = false) => call(() => done(board(local ? undefined : mem.hub, REPO_ID, local ? undefined : () => mem.hub)));
  const move = (n: string, ...states: string[]) => states.map((s) => call(() => moveCommand(n, s, repo, () => mem.hub))).at(-1)!;

  /** Its criteria checked and moved all the way to done. */
  const toDone = (n: string) => {
    call(() => checkCriteria(mem.hub, n, repo, ask));

    return move(n, ...TO_DONE);
  };

  return { home, env, repo, worktrees, tmuxLog, mem, config, start, open, remove, status, move, toDone };
}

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

test("a failing setup leaves the worktree and says so, on a first start and on a start again into a worktree", (t) => {
  const { env, repo, worktrees, config, start } = setup(t);

  config("worktree.setup", "exit 4");

  const first = start("6", { worktree: true });

  assert.equal(first.code, 0);
  assert.match(first.data.warning, /setup failed/);
  assert.ok(existsSync(join(worktrees, "feat", "6-task-6")));

  start("8");
  git(repo, env, "switch", "-q", "main");

  const again = start("8", { worktree: true });

  assert.equal(again.code, 0, JSON.stringify(again));
  assert.equal(again.data.branch, "worktree");
  assert.match(again.data.warning, /setup failed/);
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

test("opening a task inside tmux starts the agent in a new window in the worktree, ready to resume", (t) => {
  const { worktrees, tmuxLog, config, start, open } = setup(t);

  config("worktree.port_base", "4000");
  start("6", { worktree: true });
  process.env.TMUX = "/tmp/fake,1,0";
  updateUserConfig((doc) => setValue(doc, "session.launcher", "tmux"));

  const r = open("6");
  const log = readFileSync(tmuxLog, "utf8");

  assert.equal(r.data.launcher, "tmux");
  assert.match(log, new RegExp(`new-window -c ${join(worktrees, "feat", "6-task-6")} -n lth-6 -e PORT=4001`));
  assert.ok(log.includes(`claude --permission-mode auto -- '${claude.taskPrompt("6")}'`), "watched, it asks nothing either (ADR 0018)");
});

test("a task's session starts with the message its agent's adapter builds, in tmux and in the background (#121)", (t) => {
  const { home, tmuxLog, start } = setup(t);
  const agent = { ...claude, taskPrompt: (n: string) => `build ${n} alone` };
  const log = join(home, "agent.log");

  start("6", { worktree: true });
  process.env.TMUX = "/tmp/fake,1,0";
  call(() => done(openTask(agent, REPO_ID, "6", "tmux")));
  assert.match(readFileSync(tmuxLog, "utf8"), /-- 'build 6 alone'/);

  call(() => done(openTask(agent, REPO_ID, "6", "background")));

  const until = Date.now() + 5000;

  while (!existsSync(log) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);

  assert.equal(JSON.parse(readFileSync(log, "utf8").split("\n")[0]!).at(-1), "build 6 alone");
});

test("Claude's task message resumes the task, builds it with the build skill and says no one is attached (#121)", () => {
  const message = claude.taskPrompt("6");

  assert.match(message, /`lth resume 6`/);
  assert.match(message, /lth-build skill/);
  assert.match(message, /no one is attached/i);
});

test("outside tmux, opening a task prints the command", (t) => {
  const { worktrees, start, open } = setup(t);

  start("6", { worktree: true });
  updateUserConfig((doc) => setValue(doc, "session.launcher", "tmux"));

  const r = open("6");

  assert.equal(r.data.launcher, "print");
  assert.equal(r.data.command, `cd ${join(worktrees, "feat", "6-task-6")} && claude -- '${claude.taskPrompt("6")}'`);
});

test("session.launcher in the user's settings chooses the launcher: by default a tmux window inside tmux, a background session outside (ADR 0020)", (t) => {
  const { tmuxLog, start, open } = setup(t);
  const before = process.env.TMUX;

  t.after(() => (before === undefined ? delete process.env.TMUX : (process.env.TMUX = before)));
  start("6", { worktree: true });

  // Outside tmux, unset: a background session.
  delete process.env.TMUX;
  assert.equal(open("6").data.launcher, "background");

  // Inside tmux, unset: its own tmux window.
  process.env.TMUX = "/tmp/tmux-test/default,1,0";
  assert.equal(open("6").data.launcher, "tmux");

  updateUserConfig((doc) => setValue(doc, "session.launcher", "subagent"));
  assert.equal(open("6").data.launcher, "subagent", "a subagent stays available");

  updateUserConfig((doc) => setValue(doc, "session.launcher", "print"));
  assert.equal(open("6").data.launcher, "print", "tmux turned off");

  updateUserConfig((doc) => setValue(doc, "session.launcher", "background"));

  const bg = open("6");

  assert.equal(bg.data.launcher, "background");
  assert.equal(open("6", "print").data.launcher, "print", "--launcher wins over the setting");
  assert.equal(
    readFileSync(tmuxLog, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("new-window")).length,
    1,
  );

  updateUserConfig((doc) => setValue(doc, "session.launcher", "screen"));
  start("8", { worktree: true });
  assert.match(open("8").error ?? "", /session.launcher/);
});

test("the background launcher runs a session with no one attached and keeps its output with the task", (t) => {
  const { home, start, open } = setup(t);

  start("6", { worktree: true });

  const r = open("6", "background");
  const log = join(home, "agent.log");
  const until = Date.now() + 5000;

  while (!existsSync(log) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);

  assert.equal(r.data.launcher, "background");
  assert.equal(r.data.log, join(taskDir(REPO_ID, "6"), "session.log"));
  assert.deepEqual(JSON.parse(readFileSync(log, "utf8").split("\n")[0]!), [
    "-p",
    "--permission-mode",
    "auto",
    "--",
    claude.taskPrompt("6"),
  ]);
});

test("a background session runs with the permission mode of session.permissions, auto by default", (t) => {
  const { home, start, open } = setup(t);
  const log = join(home, "agent.log");

  const first = () => {
    const until = Date.now() + 5000;

    while (!existsSync(log) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);

    return JSON.parse(readFileSync(log, "utf8").split("\n")[0]!) as string[];
  };

  start("6", { worktree: true });
  updateUserConfig((doc) => setValue(doc, "session.permissions", "acceptEdits"));
  open("6", "background");

  assert.deepEqual(first(), ["-p", "--permission-mode", "acceptEdits", "--", claude.taskPrompt("6")]);

  updateUserConfig((doc) => setValue(doc, "session.permissions", "accept edits"));
  assert.match(open("6", "background").error ?? "", /session.permissions/, "one word, the agent's own mode");
});

test("doctor notes the permission mode a task session runs with, and warns while none is set", (t) => {
  setup(t);

  const before = process.env.TMUX;

  t.after(() => (before === undefined ? delete process.env.TMUX : (process.env.TMUX = before)));
  delete process.env.TMUX;
  assert.equal(sessionNote().ok, false, "a background session by default outside tmux, no mode set");
  assert.match(sessionNote().detail, /in the background/);

  process.env.TMUX = "/tmp/tmux-test/default,1,0";
  assert.match(sessionNote().detail, /in a tmux window/, "a tmux window by default inside tmux");

  updateUserConfig((doc) => setValue(doc, "session.launcher", "subagent"));
  assert.equal(sessionNote().ok, true, "subagents, with the orchestrating session's permissions");

  updateUserConfig((doc) => setValue(doc, "session.launcher", "background"));
  assert.equal(sessionNote().ok, false, "background, no mode set");
  assert.match(sessionNote().detail, /auto/);

  updateUserConfig((doc) => setValue(doc, "session.launcher", "tmux"));
  assert.equal(sessionNote().ok, false, "watched in tmux, it asks nothing either: the same mode");

  updateUserConfig((doc) => setValue(doc, "session.launcher", "print"));
  assert.equal(sessionNote().ok, true, "a printed command is the user's to run");

  updateUserConfig((doc) => setValue(doc, "session.launcher", "background"));
  updateUserConfig((doc) => setValue(doc, "session.permissions", "acceptEdits"));
  assert.deepEqual([sessionNote().ok, /acceptEdits/.test(sessionNote().detail)], [true, true]);
});

test("a task without a worktree cannot be opened", (t) => {
  const { start, open } = setup(t);

  start("6");

  assert.equal(open("6").code, 3);
});

test("status shows each task with its worktree, pull request, CI and whether it waits for the user", (t) => {
  const { repo, worktrees, mem, start, move, status } = setup(t);

  start("6", { worktree: true });
  start("8", { worktree: true });
  call(() => checkCriteria(mem.hub, "6", repo, ask));
  move("6", "aligned", "building", "built", "delivering", "in_review");

  const sha = "e".repeat(40);

  mem.pulls.push({
    number: "101",
    url: "https://github.com/owner/repo/pull/101",
    title: "t",
    body: "b",
    head: "feat/6-task-6",
    base: "main",
    headSha: sha,
    state: "open",
    draft: false,
    assignee: "",
  });
  mem.checks[sha] = [{ name: "test", state: "success" }];

  const r = status();
  const [six, eight] = r.data.tasks;

  assert.equal(r.code, 0, JSON.stringify(r));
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
  assert.equal(status(true).data.tasks[0].pr, null, "local asks no forge");
});

test("status says a task waits for a blocking decision, not for a queued one with its proposal", (t) => {
  const { repo, mem, start, move, status } = setup(t);
  const work = join(taskDir(REPO_ID, "6"), "work.md");

  start("6", { worktree: true });
  call(() => checkCriteria(mem.hub, "6", repo, ask));
  move("6", "aligned", "building");
  writeFileSync(work, "# 6\n\n## Decisions\n\n- [queue] Name the flag? — Proposal: --all\n");
  assert.equal(status(true).data.tasks[0].waits, null);
  writeFileSync(work, "# 6\n\n## Decisions\n\n- [queue] Keep the old output?\n");
  assert.equal(status(true).data.tasks[0].waits, "a blocking decision in its work file", "queued without a proposal, it blocks");
  writeFileSync(work, "# 6\n\n## Decisions\n\n- [blocking] Ship to everyone?\n");
  assert.equal(status(true).data.tasks[0].waits, "a blocking decision in its work file");
});

test("removing a done task's worktree deletes its merged branch, and refuses one not done or with changes", (t) => {
  const { worktrees, start, remove, toDone, status } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");

  start("6", { worktree: true });

  assert.equal(remove("6").code, 3, "not done yet");

  toDone("6");
  writeFileSync(join(path, "scratch.txt"), "x");

  const dirty = remove("6");

  assert.equal(dirty.code, 3);
  assert.ok(existsSync(path), "the worktree with changes stays");

  rmSync(join(path, "scratch.txt"));

  const r = remove("6");

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.ok(!existsSync(path));
  assert.equal(r.data.branch, "deleted");
  assert.equal(status(true).data.tasks[0].worktree, null);
});

test("lth work done closes the task's tmux window when it is in the worktree, and leaves a renamed or moved one", (t) => {
  const { home, worktrees, tmuxLog, start, remove, toDone } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");
  const windows = join(home, "windows.txt");

  start("6", { worktree: true });
  toDone("6");
  process.env.FAKE_TMUX_WINDOWS = windows;
  t.after(() => delete process.env.FAKE_TMUX_WINDOWS);
  writeFileSync(windows, [`@1\tlth-6\t${path}`, `@2\tmy-notes\t${path}`, `@3\tlth-6\t${home}`, `@4\tlth-66\t${path}`].join("\n") + "\n");

  const r = remove("6");

  assert.equal(r.code, 0);
  assert.equal(r.data.window, "closed");

  const kills = readFileSync(tmuxLog, "utf8")
    .split("\n")
    .filter((l) => l.startsWith("kill-window"));

  assert.deepEqual(kills, ["kill-window -t @1"], "only the window named lth-6 in the worktree");
});

test("lth work done closes the task's window when any of its panes is in the worktree, once", (t) => {
  const { home, worktrees, tmuxLog, start, remove, toDone } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");
  const windows = join(home, "windows.txt");

  start("6", { worktree: true });
  toDone("6");
  process.env.FAKE_TMUX_WINDOWS = windows;
  t.after(() => delete process.env.FAKE_TMUX_WINDOWS);
  writeFileSync(windows, [`@1\tlth-6\t${home}`, `@1\tlth-6\t${path}`, `@1\tlth-6\t${join(path, "src")}`].join("\n") + "\n");

  assert.equal(remove("6").data.window, "closed");

  const kills = readFileSync(tmuxLog, "utf8")
    .split("\n")
    .filter((l) => l.startsWith("kill-window"));

  assert.deepEqual(kills, ["kill-window -t @1"]);
});

test("lth work done with no window of the task, or no tmux server, closes nothing and says so", (t) => {
  for (const down of [false, true]) {
    const { tmuxLog, start, remove, toDone } = setup(t);

    if (down) process.env.FAKE_TMUX_DOWN = "1";

    t.after(() => delete process.env.FAKE_TMUX_DOWN);
    start("6", { worktree: true });
    toDone("6");

    const r = remove("6");

    assert.equal(r.code, 0);
    assert.equal(r.data.window, "none");
    assert.equal(r.data.session, "none");
    assert.doesNotMatch(existsSync(tmuxLog) ? readFileSync(tmuxLog, "utf8") : "", /kill-window/);
  }
});

test("lth work done leaves the window and the session lth itself runs in, and says so", (t) => {
  const { home, worktrees, tmuxLog, start, remove, toDone } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");
  const windows = join(home, "windows.txt");
  const here = process.cwd();

  start("6", { worktree: true });
  toDone("6");
  writeFileSync(windows, `@1\tlth-6\t${path}\n`);
  Object.assign(process.env, { FAKE_TMUX_WINDOWS: windows, FAKE_TMUX_SELF: "@1", TMUX_PANE: "%1" });
  t.after(() => {
    process.chdir(here);

    for (const k of ["FAKE_TMUX_WINDOWS", "FAKE_TMUX_SELF", "TMUX_PANE"]) delete process.env[k];
  });

  // This very process as the task's background session, running in its worktree.
  appendFileSync(
    join(taskDir(REPO_ID, "6"), "events.jsonl"),
    JSON.stringify({ event: "opened", launcher: "background", pid: process.pid }) + "\n",
  );
  process.chdir(path);

  const r = remove("6");

  process.chdir(here);
  assert.equal(r.data.window, "left: lth runs in it");
  assert.equal(r.data.session, "left: lth runs in it");
  assert.doesNotMatch(readFileSync(tmuxLog, "utf8"), /kill-window/);
});

test("lth work done stops the task's background session, its whole group, before removing the worktree", (t) => {
  const { home, worktrees, start, open, remove, toDone } = setup(t);
  const path = join(worktrees, "feat", "6-task-6");
  const child = join(home, "child.pid");

  // An agent that keeps running, with a process of its own in its group.
  writeFileSync(
    join(process.env.PATH!.split(":")[0]!, "claude"),
    `#!/bin/sh\n'${process.execPath}' -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)' &\necho $! > '${child}'\nexec sleep 60\n`,
    {
      mode: 0o755,
    },
  );
  start("6", { worktree: true });

  const pid = open("6", "background").data;

  toDone("6");
  appendFileSync(join(taskDir(REPO_ID, "6"), "events.jsonl"), "not json\n");

  const until = Date.now() + 5000;

  while (!existsSync(child) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);

  const opened = readFileSync(join(taskDir(REPO_ID, "6"), "events.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l))
    .find((e) => e.event === "opened");
  const r = remove("6");

  // Ended, or ended and not reaped yet by this test's process (a zombie).
  const gone = (p: number) => {
    try {
      process.kill(p, 0);
    } catch {
      return true;
    }

    try {
      return / Z /.test(readFileSync(`/proc/${p}/stat`, "utf8"));
    } catch {
      return true;
    }
  };

  assert.ok(pid);
  assert.equal(r.code, 0);
  assert.equal(r.data.session, "stopped");
  assert.ok(gone(opened.pid), "the session");
  assert.ok(gone(Number(readFileSync(child, "utf8"))), "what it started, even ignoring SIGTERM");
  assert.ok(!existsSync(path));
  assert.equal(remove("6").code, 3, "nothing left to remove");
});

test("lth work done stops every background session the task was opened with, not only the last", (t) => {
  const { start, open, remove, toDone } = setup(t);

  writeFileSync(join(process.env.PATH!.split(":")[0]!, "claude"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  start("6", { worktree: true });
  open("6", "background");
  open("6", "background");
  toDone("6");

  const pids = readFileSync(join(taskDir(REPO_ID, "6"), "events.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l))
    .filter((e) => e.event === "opened")
    .map((e) => e.pid as number);

  const running = (p: number) => {
    try {
      process.kill(p, 0);
    } catch {
      return false;
    }

    try {
      return !/ Z /.test(readFileSync(`/proc/${p}/stat`, "utf8"));
    } catch {
      return true;
    }
  };

  assert.equal(pids.length, 2);

  const r = remove("6");

  assert.equal(r.data.session, "stopped");
  assert.deepEqual(pids.filter(running), [], "both sessions");
});

test(
  "lth work done stops what an ended session left in its group inside the worktree, leaves what runs elsewhere, and says so",
  { skip: !existsSync("/proc/self") },
  (t) => {
    const { home, start, open, remove, toDone } = setup(t);
    const inside = join(home, "inside.pid");
    const outside = join(home, "outside.pid");
    const moved = join(home, "moved.pid");

    // An agent that ends at once, leaving one process in the worktree that ignores SIGTERM and one elsewhere.
    writeFileSync(
      join(process.env.PATH!.split(":")[0]!, "claude"),
      `#!/bin/sh\n'${process.execPath}' -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)' &\necho $! > '${inside}'\n(cd '${home}' && exec sleep 60) &\necho $! > '${outside}'\n'${process.execPath}' -e 'process.on("SIGTERM", () => process.chdir(process.argv[1])); setInterval(() => {}, 1000)' '${home}' &\necho $! > '${moved}'\n`,
      { mode: 0o755 },
    );
    start("6", { worktree: true });
    open("6", "background");
    toDone("6");

    const events = join(taskDir(REPO_ID, "6"), "events.jsonl");
    const leader = readFileSync(events, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l))
      .find((e) => e.event === "opened").pid as number;

    const running = (p: number) => {
      try {
        process.kill(p, 0);
      } catch {
        return false;
      }

      try {
        return !/ Z /.test(readFileSync(`/proc/${p}/stat`, "utf8"));
      } catch {
        return true;
      }
    };

    const until = Date.now() + 5000;

    while ((!existsSync(moved) || running(leader)) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);

    const kept = Number(readFileSync(outside, "utf8"));
    const left = Number(readFileSync(inside, "utf8"));
    const away = Number(readFileSync(moved, "utf8"));

    t.after(() => {
      for (const p of [kept, left, away]) {
        try {
          process.kill(p, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    });
    assert.ok(!running(leader), "the leader has ended");
    assert.ok(running(left) && running(kept) && running(away));

    const r = remove("6");

    assert.equal(r.code, 0, JSON.stringify(r));
    assert.equal(r.data.session, "not running; stopped 1 left in its group");
    assert.ok(!running(left), "the member in the worktree, even ignoring SIGTERM");
    assert.ok(running(kept), "the member running elsewhere");

    // Checked again before SIGKILL: one no longer in the worktree (or a pid now held by another process) is left.
    assert.ok(running(away), "the member that left the worktree on SIGTERM");

    const closed = readFileSync(events, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l))
      .find((e) => e.event === "session-closed");

    assert.deepEqual(closed.stopped, [left]);
  },
);

test(
  "lth work done run by what an ended session left in its group leaves that group, and says so",
  { skip: !existsSync("/proc/self") || spawnSync("setsid", ["true"]).status !== 0 },
  (t) => {
    const { home, start, open, toDone } = setup(t);
    const go = join(home, "go");
    const out = join(home, "done.json");
    const member = join(home, "member.pid");
    const cli = join(import.meta.dirname, "..", "bin", "lth.js");

    // An agent that ends at once, leaving a process in the worktree that runs `lth work done` in a group of its own.
    writeFileSync(
      join(process.env.PATH!.split(":")[0]!, "claude"),
      `#!/bin/sh\n(while [ ! -e '${go}' ]; do sleep 0.1; done; setsid '${process.execPath}' '${cli}' work done 6 > '${out}'; exec sleep 60) &\necho $! > '${member}'\n`,
      { mode: 0o755 },
    );
    start("6", { worktree: true });
    open("6", "background");
    toDone("6");

    const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    let until = Date.now() + 5000;

    while (!existsSync(member) && Date.now() < until) pause();

    const caller = Number(readFileSync(member, "utf8"));

    t.after(() => {
      try {
        process.kill(caller, "SIGKILL");
      } catch {
        // Already gone.
      }
    });
    writeFileSync(go, "");
    until = Date.now() + 15000;

    const answer = () => {
      try {
        return JSON.parse(readFileSync(out, "utf8"));
      } catch {
        return undefined;
      }
    };

    while (!answer() && Date.now() < until) pause();

    const r = answer();

    assert.equal(r.data.session, "left: lth runs in it", JSON.stringify(r));
    assert.doesNotThrow(() => process.kill(caller, 0), "the process that ran lth");
  },
);

test("a recorded session pid now held by a process running elsewhere is left alone", { skip: !existsSync("/proc/self") }, (t) => {
  const { home, start, remove, toDone } = setup(t);
  const other = spawn("sleep", ["30"], { cwd: home, stdio: "ignore" });

  t.after(() => other.kill());
  start("6", { worktree: true });
  toDone("6");
  appendFileSync(
    join(taskDir(REPO_ID, "6"), "events.jsonl"),
    JSON.stringify({ event: "opened", launcher: "background", pid: other.pid }) + "\n",
  );

  const r = remove("6");

  assert.equal(r.data.session, "not the task's");
  assert.doesNotThrow(() => process.kill(other.pid!, 0), "still running");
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

test("a task whose branch is checked out in the main checkout is told how to move it into a worktree", (t) => {
  const { start } = setup(t);

  start("6");

  const r = start("6", { worktree: true });

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.match(r.hint ?? "", /switch that checkout off feat\/6-task-6 first/);
});

/** Through lth: a repo on the fake gh with issues 6, 7 and 9 in one area and 8 in another, and a fake tmux. */
function lthSetup(t: T) {
  const home = tempDir(t);
  const state = { ...ghState(1), visibility: { "owner/repo": "private" } } as ReturnType<typeof ghState> & Record<string, unknown>;
  const gh = (n: number, area: string) => ({ ...issue(n, area), number: n, user: "jroe" });

  state.issues = {
    "owner/repo#6": gh(6, "area/forge"),
    "owner/repo#7": gh(7, "area/forge"),
    "owner/repo#8": gh(8, "area/core"),
    "owner/repo#9": gh(9, "area/forge"),
  } as never;

  const s = standIns(t, state);
  const { bin, tmuxLog } = fakeBin(t);
  const env = {
    ...withStandIns(isolatedEnv(home), s),
    PATH: `${bin}:${s.bin}:${process.env.PATH}`,
    GIT_SSH_COMMAND: "false",
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");

  lth(repo, env, "config", "set", "git.base", "main");

  const worktrees = join(home, ".local", "share", "lth", "worktrees", "github.com", "owner", "repo");

  return { env, repo, worktrees, tmuxLog };
}

test("the whole cycle through lth: tasks in worktrees, stacked or apart, opened in tmux, shown by lth status, and cleaned up from inside", (t) => {
  const { env, repo, worktrees, tmuxLog } = lthSetup(t);
  const tmux = { ...env, TMUX: "/tmp/fake,1,0" };
  const six = join(worktrees, "feat", "6-task-6");

  assert.equal(lth(repo, env, "work", "start", "6", "--worktree").code, 0);
  assert.equal(lth(repo, env, "work", "start", "7", "--worktree").json.data.near[0], "6", "--worktree alone stops on a shared area");
  assert.equal(lth(repo, env, "work", "start", "7", "--worktree", "--after", "6").json.data.task.base, "feat/6-task-6");
  assert.equal(lth(repo, env, "work", "start", "9", "--worktree", "--apart").json.data.task.base, "main");

  const opened = lth(repo, tmux, "work", "open", "6", "--launcher", "tmux");

  assert.equal(opened.json.data.launcher, "tmux");
  assert.match(readFileSync(tmuxLog, "utf8"), /^new-window -c \S+6-task-6 -n lth-6/m);
  assert.equal(lth(repo, env, "work", "open", "6", "--launcher", "nope").code, 1, "an unknown launcher is refused");
  assert.deepEqual(
    lth(repo, env, "status", "--local").json.data.tasks.map((r: { worktree: string | null }) => r.worktree !== null),
    [true, true, true],
  );

  lth(repo, env, "judge", "criteria", "6");
  for (const s of TO_DONE) lth(repo, env, "work", "move", "6", s);

  const removed = lth(six, env, "work", "done", "6");

  assert.equal(removed.code, 0, JSON.stringify(removed.json));
  assert.equal(removed.json.data.branch, "deleted", "run from inside the worktree, the merged branch is still deleted");
  assert.equal(lth(repo, env, "status").json.data.tasks[0].worktree, null);
});

test("the background launcher fails when the agent cannot be started", (t) => {
  const { env, repo } = lthSetup(t);
  const bin = join(tempDir(t), "onlygit");

  lth(repo, env, "work", "start", "6", "--worktree");
  mkdirSync(bin);
  symlinkSync(spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim(), join(bin, "git"));

  const r = lth(repo, { ...env, PATH: bin }, "work", "open", "6", "--launcher", "background");

  assert.equal(r.code, 1, JSON.stringify(r.json));
  assert.match(r.json.error ?? "", /could not be started/);
});

test("Claude Code can continue a folder's session only when it left a conversation there", (t) => {
  const config = tempDir(t);
  const folder = "/home/someone/wt/feat/6-task-6";
  const projects = join(config, "projects", "-home-someone-wt-feat-6-task-6");

  process.env.CLAUDE_CONFIG_DIR = config;
  t.after(() => delete process.env.CLAUDE_CONFIG_DIR);
  assert.equal(claude.canContinue(folder), false);

  mkdirSync(projects, { recursive: true });
  assert.equal(claude.canContinue(folder), false, "an empty folder holds no conversation");

  writeFileSync(join(projects, "a1b2.jsonl"), "{}\n");
  assert.equal(claude.canContinue(folder), true);
});

test("Claude Code finds a folder's conversation through the folder's real path", (t) => {
  const config = tempDir(t);
  const real = join(tempDir(t), "wt");
  const link = join(tempDir(t), "link");

  mkdirSync(real);
  symlinkSync(real, link);
  process.env.CLAUDE_CONFIG_DIR = config;
  t.after(() => delete process.env.CLAUDE_CONFIG_DIR);

  const projects = join(config, "projects", realpathSync(real).replace(/[^A-Za-z0-9]/g, "-"));

  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, "a1b2.jsonl"), "{}\n");
  assert.equal(claude.canContinue(link), true);
});

test("opened as a subagent, a task starts nothing: lth gives the adapter's brief and records the opening", (t) => {
  const { worktrees, start, open, status } = setup(t);

  start("6", { worktree: true });

  const r = open("6", "subagent");
  const wt = join(worktrees, "feat", "6-task-6");

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.launcher, "subagent");
  assert.equal(r.data.worktree, wt);
  assert.equal(r.data.pid, undefined, "nothing started");
  assert.match(r.data.brief, /#6/);
  assert.ok(r.data.brief.includes(wt), "names the worktree");
  assert.ok(r.data.brief.includes(`git -C '${wt}'`), "git runs in the worktree, not in the subagent's own folder");
  assert.match(r.data.brief, /lth-build/);
  assert.match(r.data.brief, /BUILT/);
  assert.match(r.data.brief, /no process/i);

  const opened = readFileSync(join(taskDir(REPO_ID, "6"), "events.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l.includes('"opened"'))
    .map((l) => JSON.parse(l));

  assert.deepEqual(
    opened.map((e) => e.launcher),
    ["subagent"],
  );

  // Opened again from its state, as when the subagent was lost with its session.
  assert.equal(open("6", "subagent").code, 0);

  // lth status says how each open task was opened.
  start("8", { worktree: true });
  assert.deepEqual(
    status(true).data.tasks.map((r: { issue: string; launcher: string | null }) => [r.issue, r.launcher]),
    [
      ["6", "subagent"],
      ["8", null],
    ],
  );
});

test(
  "lth work done lists what still runs in the worktree and keeps it; --stop stops only what this agent session started, orphaned too",
  { skip: !existsSync("/proc/self") },
  (t) => {
    const { home, worktrees, start, open, toDone, repo } = setup(t);
    const wt = join(worktrees, "feat", "6-task-6");
    const pids = join(home, "pids");
    const session = "424242";

    start("6", { worktree: true });
    open("6", "subagent");
    toDone("6");

    // Each started detached from the test and orphaned at once, with or without the agent's session in its environment.
    const orphan = (cwd: string, env: NodeJS.ProcessEnv, code: string) => {
      spawnSync("sh", ["-c", `cd '${cwd}' && ('${process.execPath}' -e '${code}' </dev/null >/dev/null 2>&1 & echo $! >> '${pids}')`], {
        stdio: "ignore",
        timeout: 5000,
        env,
      });

      return Number(readFileSync(pids, "utf8").trim().split("\n").at(-1));
    };

    const plain = { ...process.env };

    delete plain.CLAUDE_PID;

    const left = orphan(wt, { ...plain, CLAUDE_PID: session }, 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)');
    const user = orphan(wt, plain, "setInterval(() => {}, 1000)");
    const elsewhere = orphan(home, { ...plain, CLAUDE_PID: session }, "setInterval(() => {}, 1000)");

    t.after(() => {
      for (const p of [left, user, elsewhere]) {
        try {
          process.kill(p, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    });

    // lth runs in that agent session.
    const before = process.env.CLAUDE_PID;

    process.env.CLAUDE_PID = session;
    t.after(() => (before === undefined ? delete process.env.CLAUDE_PID : (process.env.CLAUDE_PID = before)));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);

    // Without --stop: nothing is stopped, the worktree stays, and what runs there is named.
    const kept = call(() => done(removeWorktree(repo, REPO_ID, "6", claude)));

    assert.equal(kept.code, 3, JSON.stringify(kept));
    assert.match(kept.error!, /still run/);
    assert.match(kept.hint!, /lth work done 6 --stop/);
    assert.deepEqual(
      (kept.data as { running: { pid: number; ours: boolean }[] }).running.map((r) => [r.pid, r.ours]).sort(),
      [
        [left, true],
        [user, false],
      ].sort(),
    );
    assert.equal(existsSync(wt), true, "the worktree is kept");
    assert.equal((kept.data as { processes: string }).processes, "2 still running", "what the answer and the log say");
    assert.ok(
      (kept.data as { running: { command: string }[] }).running.every((r) => r.command === "node"),
      "each named by its program, never its arguments",
    );
    assert.doesNotMatch(JSON.stringify(kept), /setInterval/, "no argument reaches the answer");
    assert.equal(alive(left) && alive(user), true, "nothing stopped");

    // --stop stops what this session started; the user's program still keeps the worktree.
    const stopped = call(() => done(removeWorktree(repo, REPO_ID, "6", claude, true)));

    assert.equal(stopped.code, 3, JSON.stringify(stopped));
    assert.equal(alive(left), false, "this session's orphaned leftover, even ignoring SIGTERM");
    assert.equal(alive(user), true, "the user's program is never stopped by lth");
    assert.equal((stopped.data as { processes: string }).processes, "stopped 1; 1 still running");
    assert.deepEqual(
      (stopped.data as { running: { pid: number }[] }).running.map((r) => r.pid),
      [user],
    );
    assert.equal(alive(elsewhere), true, "the one elsewhere");

    // Once the user's program has ended, the worktree goes.
    process.kill(user, "SIGKILL");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);

    const removed = call(() => done(removeWorktree(repo, REPO_ID, "6", claude, true)));

    assert.equal(removed.code, 0, JSON.stringify(removed));
    assert.equal(existsSync(wt), false);
  },
);

test(
  "lth work done --stop from outside an agent's session stops nothing, and names what runs",
  { skip: !existsSync("/proc/self") },
  (t) => {
    const { worktrees, start, open, toDone, repo } = setup(t);
    const wt = join(worktrees, "feat", "6-task-6");

    start("6", { worktree: true });
    open("6", "subagent");
    toDone("6");

    const left = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", cwd: wt });

    t.after(() => {
      try {
        process.kill(left.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);

    const agent: AgentAdapter = { ...claude, agentSession: () => undefined };
    const r = call(() => done(removeWorktree(repo, REPO_ID, "6", agent, true)));

    assert.equal(r.code, 3);
    assert.deepEqual(
      (r.data as { running: { pid: number; ours: boolean }[] }).running.map((p) => [p.pid, p.ours]),
      [[left.pid, false]],
    );
    assert.equal(alive(left.pid!), true);
  },
);

test("the subagent's brief quotes the worktree in the commands it gives, so a path with a space still works", () => {
  const worktree = "/home/a b/wt/feat/6-task-6";
  const brief = claude.subagentBrief({ issue: "6", worktree, lth: "lth" });

  assert.ok(brief.includes(`cd '${worktree}' && `), brief);
  assert.ok(brief.includes(`git -C '${worktree}' `), brief);
});

test("what lth work done says of the processes left in a worktree follows whose they are", () => {
  const ours = { pid: 11, command: "vitest", ours: true };
  const theirs = { pid: 12, command: "tmux", ours: false };

  assert.match(leftHint("6", [ours], false), /lth work done 6 --stop/);
  assert.match(
    leftHint("6", [ours], true),
    /this session's survived --stop: 11/,
    "one of ours that outlived SIGKILL is not called the user's",
  );
  assert.match(leftHint("6", [theirs], true), /not started by this session/);
  assert.doesNotMatch(leftHint("6", [theirs], true), /--stop/);
});

test(
  "lth work done --stop sends SIGKILL only to a process still of this session: a pid that changed hands is left",
  { skip: !existsSync("/proc/self") },
  (t) => {
    const { worktrees, start, open, toDone, repo } = setup(t);
    const wt = join(worktrees, "feat", "6-task-6");

    start("6", { worktree: true });
    open("6", "subagent");
    toDone("6");

    // It ignores SIGTERM, and after it the adapter no longer says it is this session's, as for a pid given to another process.
    const left = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      cwd: wt,
    });

    t.after(() => {
      try {
        process.kill(left.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);

    let asked = 0;
    const agent: AgentAdapter = {
      ...claude,
      agentSession: (pid?: number) => {
        if (pid === undefined) return "s";

        asked++;

        return asked <= 1 ? "s" : undefined;
      },
    };
    const r = call(() => done(removeWorktree(repo, REPO_ID, "6", agent, true)));

    assert.equal(r.code, 3, JSON.stringify(r));
    assert.equal(alive(left.pid!), true, "not killed once it was no longer this session's");
  },
);

test("a subagent's brief gives the task's own port when the repo sets one", (t) => {
  const { config, start, open } = setup(t);

  config("worktree.port_base", "4000");
  start("6", { worktree: true });

  const brief: string = open("6", "subagent").data.brief;

  assert.match(brief, /&& PORT=4001 `/, "every command runs with it");
  assert.match(brief, /own port is 4001/);
  assert.doesNotMatch(claude.subagentBrief({ issue: "7", worktree: "/w", lth: "lth" }), /PORT=/, "none without one");
});
