import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { readState, taskDir, taskFiles, writeState } from "../src/task.ts";
import { dropTask } from "../src/work.ts";
import { alive } from "../src/worktree-proc.ts";
import { call, REPO_ID } from "./harness.ts";
import { git, lth, tempDir } from "./helpers.ts";
import { setup } from "./harness-tasks.ts";

/** A task in a worktree and a session another tool made (#267, ADR 0036). */

type T = Parameters<typeof tempDir>[0];

const events = (n: string) => readFileSync(taskFiles(taskDir(REPO_ID, n)).events, "utf8");
const saved = (n: string) => readState(taskDir(REPO_ID, n));

/** The shared setup, with worktrees made as a tool makes them: with git, in a folder of its own. */
function toolSetup(t: T) {
  const s = setup(t);
  const folder = realpathSync(tempDir(t));

  const toolWorktree = (branch: string) => {
    const path = join(folder, branch.replaceAll("/", "-"));

    git(s.repo, s.env, "worktree", "add", "-q", "-b", branch, path, "main");

    return path;
  };

  return { ...s, folder, toolWorktree };
}

test("--here takes the checkout and branch a tool made, as they are, and records the worktree as external", (t) => {
  const { env, repo, worktrees, config, start, toolWorktree } = toolSetup(t);
  const path = toolWorktree("tool/amber-fox");

  config("worktree.setup", "touch prepared.txt");
  config("worktree.port_base", "4000");
  mkdirSync(join(path, "src"));
  writeFileSync(join(path, "src", "wip.txt"), "x");

  const r = start("6", { here: join(path, "src") });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.task.worktree, path, "its top, also from a folder inside");
  assert.equal(r.data.task.external, true);
  assert.equal(r.data.task.branch, "tool/amber-fox");
  assert.equal(r.data.task.base, "main");
  assert.equal(r.data.task.port, 4001);
  assert.equal(r.data.task.issueStatus, "in-progress");
  assert.match(events("6"), /"event":"worktree"[^\n]*"external":true/);
  assert.equal(git(path, env, "branch", "--show-current"), "tool/amber-fox");
  assert.equal(git(repo, env, "branch", "--list", "feat/*"), "", "no branch of lathe's");
  assert.ok(!existsSync(worktrees), "no worktree of lathe's");
  assert.ok(!existsSync(join(path, "prepared.txt")), "the tool prepares its own worktree");

  const again = start("6", { here: path });

  assert.equal(again.code, 0, JSON.stringify(again));
  assert.equal(again.data.created, false);
  assert.equal(again.data.task.external, true);
});

test("--here refuses the base branch, a detached HEAD and the main checkout, and makes no task", (t) => {
  const { env, repo, start, toolWorktree } = toolSetup(t);
  const path = toolWorktree("tool/amber-fox");

  git(repo, env, "switch", "-q", "-c", "elsewhere");
  assert.equal(start("6", { here: repo }).code, 3, "the main checkout is the orchestrating session's");

  git(path, env, "switch", "-q", "main");

  const base = start("6", { here: path });

  assert.equal(base.code, 3);
  assert.match(base.error ?? "", /main/);

  git(path, env, "switch", "-q", "--detach");
  assert.equal(start("6", { here: path }).code, 3, "detached");
  assert.ok(!existsSync(taskDir(REPO_ID, "6")));
});

test("--here refuses a worktree or a branch another task has, and one lathe made", (t) => {
  const { env, start, toolWorktree } = toolSetup(t);
  const path = toolWorktree("tool/amber-fox");

  start("6", { here: path });
  assert.equal(start("8", { here: path }).code, 3, "another task's branch");

  git(path, env, "switch", "-q", "-c", "tool/other");
  assert.equal(start("8", { here: path }).code, 3, "another task's worktree, on another branch");
  assert.equal(start("6", { here: path }).code, 3, "the task is on the branch it started on");
  assert.ok(!existsSync(taskDir(REPO_ID, "8")));

  const own = start("8", { worktree: true }).data.task.worktree as string;

  assert.equal(start("8", { here: own }).code, 3);
  assert.equal(saved("8")!.external, undefined, "lathe's worktree stays lathe's");
});

test("--here refuses a worktree a done task still has recorded, lathe's or a tool's, until that task lets go of it", (t) => {
  const { env, start, remove, toDone, toolWorktree } = toolSetup(t);
  const own = start("6", { worktree: true }).data.task.worktree as string;

  toDone("6");
  git(own, env, "switch", "-q", "-c", "next");
  assert.equal(start("8", { here: own }).code, 3, "lathe's, which lth work done 6 will remove");

  const tools = toolWorktree("tool/amber-fox");

  start("7", { here: tools });
  toDone("7");
  git(tools, env, "switch", "-q", "-c", "tool/next");

  const held = start("8", { here: tools });

  assert.equal(held.code, 3);
  assert.match(held.hint ?? "", /lth work done 7/);
  assert.ok(!existsSync(taskDir(REPO_ID, "8")));

  remove("7");
  assert.equal(start("8", { here: tools }).code, 0, "let go of, it is free");
});

test("lth work done never removes nor stops anything in a worktree another task holds as external", (t) => {
  const { start, remove, toDone, repo } = toolSetup(t);
  const own = start("6", { worktree: true }).data.task.worktree as string;

  toDone("6");
  start("8");
  // As an lth without the refusal at the start recorded it.
  writeState(taskDir(REPO_ID, "8"), { ...saved("8")!, worktree: own, external: true });

  const r = remove("6", repo, true);

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.match(r.error ?? "", /8/);
  assert.ok(existsSync(own));
  assert.doesNotMatch(events("6"), /session-closed/, "refused before anything is stopped");
});

test("--after with --here warns when the tool's branch does not hold the parent's commits, and starts the task", (t) => {
  const { env, start, toolWorktree } = toolSetup(t);
  const parent = start("6", { worktree: true }).data.task;

  git(parent.worktree, env, "commit", "-q", "--allow-empty", "-m", "feat(core): the parent's work");

  const without = start("7", { here: toolWorktree("tool/without"), after: "6" });

  assert.equal(without.code, 0, JSON.stringify(without));
  assert.equal(without.data.task.base, parent.branch);
  assert.ok(without.data.warning?.includes(parent.branch), "said");

  const path = toolWorktree("tool/with");

  git(path, env, "merge", "-q", "--ff-only", parent.branch);
  assert.equal(start("8", { here: path, after: "6" }).data.warning, undefined);
});

test("--here counts for the limit of tasks, and its way on past a shared area keeps --here", (t) => {
  const { config, start, toolWorktree } = toolSetup(t);

  start("6", { here: toolWorktree("tool/one") });

  const two = toolWorktree("tool/two");
  const near = start("7", { here: two });

  assert.equal(near.code, 3);
  assert.match(near.hint ?? "", /--apart --here/);

  config("tasks.max", "1");
  assert.match(start("8", { here: two }).error ?? "", /limit is 1/);
});

test("an external task whose worktree is gone gets one of lathe's only when asked", (t) => {
  const { env, repo, worktrees, start, toolWorktree } = toolSetup(t);
  const path = toolWorktree("tool/amber-fox");

  start("6", { here: path });
  git(repo, env, "worktree", "remove", path);

  assert.equal(start("6").code, 3);
  assert.equal(saved("6")!.worktree, path);

  const r = start("6", { worktree: true });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.task.worktree, join(worktrees, "tool", "amber-fox"));
  assert.equal(r.data.task.external, undefined, "lathe made this one, and removes it");
});

test("opening with the external launcher starts nothing, gives the text to start the session with and records it", (t) => {
  const { home, tmuxLog, start, open, status, toolWorktree } = toolSetup(t);
  const path = toolWorktree("tool/amber-fox");
  const row = () => status(true).data.tasks[0];

  start("6", { here: path });
  process.env.TMUX = "/tmp/fake,1,0";
  assert.equal(row().external, true, "external before it is opened");
  assert.equal(row().launcher, "external", "the tool runs its session");

  const r = open("6", "external");

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(r.data, { launcher: "external", prompt: claude.taskPrompt("6"), worktree: path });
  assert.match(events("6"), /"event":"opened","launcher":"external"/);
  assert.equal(row().launcher, "external");

  assert.equal(open("6").data.launcher, "external", "with no launcher named, also inside tmux");

  writeState(taskDir(REPO_ID, "6"), { ...saved("6")!, port: 4001 });
  assert.match(open("6").data.prompt, /PORT=4001/, "the task's port, as every launcher gives it");

  for (const launcher of ["tmux", "background", "subagent", "print"] as const) assert.equal(open("6", launcher).code, 3, launcher);

  assert.ok(!existsSync(tmuxLog) || !readFileSync(tmuxLog, "utf8").includes("new-window"));
  assert.ok(!existsSync(join(home, "agent.log")), "no agent started");
});

test("lth status says a task in lathe's own worktree is not external", (t) => {
  const { start, status } = toolSetup(t);

  start("6", { worktree: true });
  assert.equal(status(true).data.tasks[0].external, false);
});

/** A process of this agent session's in `cwd`: one --stop would stop in a worktree of lathe's. */
function running(t: T, cwd: string): number {
  const child = spawn("sleep", ["60"], {
    cwd,
    detached: true,
    stdio: "ignore",
    env: { ...process.env, CLAUDE_PID: process.env.CLAUDE_PID },
  });

  child.unref();
  t.after(() => process.kill(child.pid!, "SIGKILL"));

  return child.pid!;
}

test("lth work done on an external task removes nothing and stops nothing, and says to remove the worktree in the tool", (t) => {
  const { env, home, repo, tmuxLog, start, open, remove, toDone, toolWorktree } = toolSetup(t);
  const path = toolWorktree("tool/amber-fox");
  const windows = join(home, "windows.txt");
  const before = process.env.CLAUDE_PID;

  process.env.CLAUDE_PID = String(process.pid);
  process.env.FAKE_TMUX_WINDOWS = windows;
  t.after(() => {
    delete process.env.FAKE_TMUX_WINDOWS;

    if (before === undefined) delete process.env.CLAUDE_PID;
    else process.env.CLAUDE_PID = before;
  });

  start("6", { here: path });
  open("6");
  assert.equal(remove("6").code, 3, "not done yet");
  toDone("6");

  // All that would be stopped, closed or refused in a worktree of lathe's.
  const pid = running(t, path);

  writeFileSync(windows, `@1\tlth-6\t${path}\n`);
  writeFileSync(join(path, "scratch.txt"), "x");

  const r = remove("6", repo, true);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.removed, null);
  assert.equal(r.data.external, path);
  assert.match(r.data.next, /in the tool/);
  assert.ok(r.data.next.includes(path));
  assert.ok(existsSync(join(path, "scratch.txt")));
  assert.ok(alive(pid));
  assert.ok(!existsSync(tmuxLog) || !readFileSync(tmuxLog, "utf8").includes("kill-"));
  assert.notEqual(git(repo, env, "branch", "--list", "tool/amber-fox"), "", "its branch is kept");
  assert.equal(saved("6")!.worktree, undefined, "the task holds it no more");
  assert.equal(remove("6").code, 3, "nothing left to do");
});

test("lth work done on an external task works once the tool removed the worktree", (t) => {
  const { env, repo, start, remove, toDone, toolWorktree } = toolSetup(t);
  const path = toolWorktree("tool/amber-fox");

  start("6", { here: path });
  toDone("6");
  git(repo, env, "worktree", "remove", path);
  writeFileSync(join(taskDir(REPO_ID, "6"), "env.json"), JSON.stringify({ pid: 2 ** 22 + 7, started: "1" }));

  const r = remove("6");

  assert.equal(r.code, 0);
  assert.match(r.data.next, /lth env down 6/, "an environment still recorded as up is said");
  assert.equal(saved("6")!.worktree, undefined);
});

test("lth work drop on an external task leaves its worktree and its branch to the tool", (t) => {
  const { env, repo, start, toolWorktree } = toolSetup(t);
  const path = toolWorktree("tool/amber-fox");

  start("6", { here: path });
  writeFileSync(join(path, "scratch.txt"), "x");

  const { hash } = call(() => dropTask(repo, "6", "given up")).data;
  const r = call(() => dropTask(repo, "6", "given up", hash));

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.worktree, null);
  assert.match(r.data.next, /in the tool/);
  assert.ok(existsSync(join(path, "scratch.txt")));
  assert.equal(git(path, env, "branch", "--show-current"), "tool/amber-fox");
  assert.equal(saved("6")!.state, "done");
});

test("the lth command takes --here and --launcher external, and refuses --here with --worktree", (t) => {
  const { env, start, toolWorktree } = toolSetup(t);
  const path = toolWorktree("tool/amber-fox");

  assert.equal(lth(path, env, "work", "start", "6", "--here", "--worktree").code, 1);

  start("6", { here: path });

  const opened = lth(path, env, "work", "open", "6", "--launcher", "external");

  assert.equal(opened.code, 0, JSON.stringify(opened));
  assert.equal(opened.json.data.launcher, "external");
});
