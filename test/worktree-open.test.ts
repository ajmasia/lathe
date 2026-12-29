import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { setValue, updateUserConfig } from "../src/config.ts";
import { checkCriteria } from "../src/judge.ts";
import { done } from "../src/output.ts";
import { taskDir } from "../src/task.ts";
import { openTask, sessionNote } from "../src/worktree.ts";
import { ask, call, REPO_ID } from "./harness.ts";
import { isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";
import { fakeBin, firstAgentCall, issue, setup, TO_DONE } from "./harness-tasks.ts";

type T = Parameters<typeof tempDir>[0];

test("opening a task inside tmux starts the agent in a new window in the worktree, ready to resume", (t) => {
  const { worktrees, tmuxLog, config, start, open } = setup(t);

  config("worktree.port_base", "4000");
  start("6", { worktree: true });
  process.env.TMUX = "/tmp/fake,1,0";
  updateUserConfig((doc) => setValue(doc, "session.launcher", "tmux"));

  const r = open("6");
  const log = readFileSync(tmuxLog, "utf8");

  assert.equal(r.data.launcher, "tmux");
  assert.match(log, new RegExp(`new-window -d -c ${join(worktrees, "feat", "6-task-6")} -n lth-6 -e PORT=4001`));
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

  assert.equal(firstAgentCall(log).at(-1), "build 6 alone");
});

test("Claude's task message resumes the task, builds it with the build skill and says no one is attached (#121)", () => {
  const message = claude.taskPrompt("6");

  assert.match(message, /`lth resume 6`/);
  assert.match(message, /lth-build skill/);
  assert.match(message, /no one is attached/i);
});

test("outside tmux, opening a task prints the command", (t) => {
  const { worktrees, start, open, status } = setup(t);

  start("6", { worktree: true });
  updateUserConfig((doc) => setValue(doc, "session.launcher", "tmux"));

  const r = open("6");

  assert.equal(r.data.launcher, "print");
  assert.equal(r.data.command, `cd ${join(worktrees, "feat", "6-task-6")} && claude -- '${claude.taskPrompt("6")}'`);
  assert.equal(status(true).data.tasks[0].launcher, "print", "recorded, for its session to hand over by it");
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

test("a background session's log is read only once its first line is whole, and a log with none fails saying so (#202)", (t) => {
  const log = join(tempDir(t), "agent.log");
  const missing = { message: "the background session wrote no line to its log" };

  assert.throws(() => firstAgentCall(log, 50), missing, "no log");
  writeFileSync(log, "");
  assert.throws(() => firstAgentCall(log, 50), missing, "an empty log");
  writeFileSync(log, '["-p",');
  assert.throws(() => firstAgentCall(log, 50), missing, "half a line");

  // The rest of the line comes while it waits, from another process: the wait blocks this one.
  const writer = spawn("sh", ["-c", `sleep 0.2; printf '"go"]\\n' >> "$1"`, "sh", log], { stdio: "ignore" });

  t.after(() => writer.kill());
  assert.deepEqual(firstAgentCall(log), ["-p", "go"]);
});

test("the background launcher runs a session with no one attached and keeps its output with the task", (t) => {
  const { home, start, open } = setup(t);

  start("6", { worktree: true });

  const r = open("6", "background");

  assert.equal(r.data.launcher, "background");
  assert.equal(r.data.log, join(taskDir(REPO_ID, "6"), "session.log"));
  assert.deepEqual(firstAgentCall(join(home, "agent.log")), ["-p", "--permission-mode", "auto", "--", claude.taskPrompt("6")]);
});

test("a background session runs with the permission mode of session.permissions, auto by default", (t) => {
  const { home, start, open } = setup(t);

  start("6", { worktree: true });
  updateUserConfig((doc) => setValue(doc, "session.permissions", "acceptEdits"));
  open("6", "background");

  assert.deepEqual(firstAgentCall(join(home, "agent.log")), ["-p", "--permission-mode", "acceptEdits", "--", claude.taskPrompt("6")]);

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
  assert.match(readFileSync(tmuxLog, "utf8"), /^new-window -d -c \S+6-task-6 -n lth-6/m);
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

test("the subagent's brief quotes the worktree in the commands it gives, so a path with a space still works", () => {
  const worktree = "/home/a b/wt/feat/6-task-6";
  const brief = claude.subagentBrief({ issue: "6", worktree, lth: "lth" });

  assert.ok(brief.includes(`cd '${worktree}' && `), brief);
  assert.ok(brief.includes(`git -C '${worktree}' `), brief);
});

test("a subagent's brief gives the task's own port when the repo sets one", (t) => {
  const { config, start, open } = setup(t);

  config("worktree.port_base", "4000");
  start("6", { worktree: true });

  const brief: string = open("6", "subagent").data.brief;

  assert.match(brief, /&& PORT=4001 `/, "every command runs with it");
  assert.match(brief, /own port is 4001/);
  assert.doesNotMatch(claude.subagentBrief({ issue: "7", worktree: "/w", lth: "lth" }), /PORT=/, "none without one");
});
