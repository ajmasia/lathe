import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

function setup(t: T) {
  const home = tempDir(t);
  const state = ghState(1);

  state.issues["owner/repo#6"].labels = ["type/feature", "status/ready-for-agent", "area/core"];
  state.issues["owner/repo#6"].user = "jroe";
  state.issues["owner/repo#6"].body = "## What\nx\n\n## Criteria\n- [ ] It starts.\n- [ ] It resumes.\n\n## Check\ny";

  const s = standIns(t, state);
  const env = withStandIns(isolatedEnv(home), s);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");

  lth(repo, env, "config", "set", "git.base", "main");

  const labels = () => (JSON.parse(readFileSync(s.stateFile, "utf8")) as ReturnType<typeof ghState>).issues["owner/repo#6"].labels;
  const taskDir = join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "tasks", "6");

  return { home, env, repo, labels, taskDir };
}

test("lth work start opens the task outside the repo, creates its branch from the base and moves the issue to in progress", (t) => {
  const { env, repo, labels, taskDir } = setup(t);
  const r = lth(repo, env, "work", "start", "6");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.data.task.branch, "feat/6-github-on-the-contract");
  assert.equal(r.json.data.task.state, "new");
  assert.equal(git(repo, env, "branch", "--show-current"), "feat/6-github-on-the-contract");
  assert.deepEqual(labels(), ["type/feature", "area/core", "status/in-progress"]);

  for (const f of ["work.md", "state.json", "events.jsonl"]) assert.ok(existsSync(join(taskDir, f)), f);

  assert.match(readFileSync(join(taskDir, "work.md"), "utf8"), /## Criteria\n\n- \[ \] It starts\.\n- \[ \] It resumes\./);
  assert.equal(git(repo, env, "status", "--porcelain", "--ignored"), "", "nothing in the repo");
});

test("starting a task again keeps its files and switches back to its branch", (t) => {
  const { env, repo, taskDir } = setup(t);

  lth(repo, env, "work", "start", "6");
  writeFileSync(join(taskDir, "work.md"), "# mine\n");
  git(repo, env, "switch", "-q", "main");

  const r = lth(repo, env, "work", "start", "6");

  assert.equal(r.code, 0);
  assert.equal(r.json.data.created, false);
  assert.equal(readFileSync(join(taskDir, "work.md"), "utf8"), "# mine\n");
  assert.equal(git(repo, env, "branch", "--show-current"), "feat/6-github-on-the-contract");
});

test("a task is moved only through lth work move, each move checked", (t) => {
  const { env, repo, taskDir } = setup(t);

  lth(repo, env, "work", "start", "6");

  lth(repo, env, "judge", "criteria", "6");
  assert.equal(lth(repo, env, "work", "move", "6", "aligned").json.data.task.state, "aligned");

  const refused = lth(repo, env, "work", "move", "6", "done");

  assert.equal(refused.code, 3);
  assert.match(refused.json.hint ?? "", /building, blocked/);

  const events = readFileSync(join(taskDir, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

  assert.deepEqual(
    events.map((e) => e.event),
    ["started", "status", "criteria-checked", "moved"],
  );
});

test("the grill skill reads the task before moving it, and the answers are the ones it expects", (t) => {
  const { env, repo } = setup(t);
  const grill = readFileSync(join(import.meta.dirname, "..", "skills", "grill", "SKILL.md"), "utf8");

  assert.match(grill, /`lth resume <id>`, and move it only from `new`/);
  assert.match(grill, /`lth work move <id> aligned`/);

  // Not started yet: the skill tells the user to start it.
  const missing = lth(repo, env, "resume", "6");

  assert.equal(missing.code, 3);
  assert.match(missing.json.error ?? "", /no task for 6/);
  assert.match(grill, /`no task for <id>`[^]*`lth work start <id>`/);

  // Started: new, so the skill moves it.
  lth(repo, env, "work", "start", "6");

  assert.equal(lth(repo, env, "resume", "6").json.data.task.state, "new");
  lth(repo, env, "judge", "criteria", "6");
  assert.equal(lth(repo, env, "work", "move", "6", "aligned").json.data.task.state, "aligned");

  // Gone further: the skill leaves it; a move back would be refused anyway.
  lth(repo, env, "work", "move", "6", "building");

  lth(repo, env, "judge", "criteria", "6");
  assert.equal(lth(repo, env, "work", "move", "6", "aligned").code, 3);
  assert.match(grill, /Any other state \(already aligned or further on\): say so and leave the task where it is/);
});

test("a task blocked after it was aligned would be unblocked by a move to aligned, so the skill never moves a blocked task", (t) => {
  const { env, repo } = setup(t);
  const grill = readFileSync(join(import.meta.dirname, "..", "skills", "grill", "SKILL.md"), "utf8");

  lth(repo, env, "work", "start", "6");
  lth(repo, env, "judge", "criteria", "6");
  lth(repo, env, "work", "move", "6", "aligned");
  lth(repo, env, "work", "move", "6", "blocked");

  // What the skill reads: blocked. The move it must not run would succeed and drop the block.
  assert.equal(lth(repo, env, "resume", "6").json.data.task.state, "blocked");
  lth(repo, env, "judge", "criteria", "6");
  assert.equal(lth(repo, env, "work", "move", "6", "aligned").json.data.task.state, "aligned");
  assert.match(grill, /`blocked`: what blocks it is the user's to solve; never move it yourself/);
});

test("a task started, the session gone, and resumed: state, criteria, evidence and next step come back", (t) => {
  const { env, repo, taskDir } = setup(t);

  lth(repo, env, "work", "start", "6");
  lth(repo, env, "judge", "criteria", "6");
  lth(repo, env, "work", "move", "6", "aligned");
  lth(repo, env, "work", "move", "6", "building");

  const work = readFileSync(join(taskDir, "work.md"), "utf8")
    .replace("- [ ] It starts.", "- [x] It starts.")
    .replace("<per criterion: the command and what it showed, or `not run` and why>", "It starts: lth work start 6 exit 0.")
    .replace("<the single next step>", "Write the resume test.");

  writeFileSync(join(taskDir, "work.md"), work);

  // A new process, with nothing but the files: the branch names the task.
  const r = lth(repo, env, "resume");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.data.task.state, "building");
  assert.deepEqual(r.json.data.criteria, [
    { text: "It starts.", met: true },
    { text: "It resumes.", met: false },
  ]);
  assert.equal(r.json.data.evidence, "It starts: lth work start 6 exit 0.");
  assert.equal(r.json.data.next, "Write the resume test.");
  assert.match(r.json.data.step, /lth work move 6 built/);
});

test("resume with no task says how to start one", (t) => {
  const { env, repo } = setup(t);
  const r = lth(repo, env, "resume", "6");

  assert.equal(r.code, 3);
  assert.match(r.json.hint ?? "", /lth work start 6/);
});

test("a task does not start over uncommitted changes", (t) => {
  const { env, repo } = setup(t);

  writeFileSync(join(repo, "a.txt"), "a");
  git(repo, env, "add", "a.txt");

  const r = lth(repo, env, "work", "start", "6");

  assert.equal(r.code, 1);
  assert.match(r.json.error ?? "", /uncommitted/);
});

test("a tracker that fails to move the issue leaves the task started, with a warning in the answer and the log", (t) => {
  const { env: base, repo, home } = setup(t);
  // The stand-in's issue is the user's own here, so its criteria can be checked.
  const env = { ...base, STANDIN_AUTHOR: "standin-user" };
  const ro = { ...env, STANDIN_STATUS_FAILS: "1" };

  lth(repo, ro, "config", "set", "tracker", "tool:standin");

  const r = lth(repo, ro, "work", "start", "7");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.data.created, true);
  assert.match(r.json.data.warning, /not moved to in-progress/);

  const log = readFileSync(
    join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "tasks", "7", "events.jsonl"),
    "utf8",
  );

  assert.match(log, /status-failed/);
});

test("resume on a fresh task gives the state's next step, not the template's placeholders", (t) => {
  const { env, repo } = setup(t);

  lth(repo, env, "work", "start", "6");

  const r = lth(repo, env, "resume");

  assert.equal(r.json.data.evidence, "");
  assert.match(r.json.data.next, /align the task with the user/);
});

test("starting again retries a move to in progress that failed", (t) => {
  const { env: base, repo, home } = setup(t);
  // The stand-in's issue is the user's own here, so its criteria can be checked.
  const env = { ...base, STANDIN_AUTHOR: "standin-user" };
  const ro = { ...env, STANDIN_STATUS_FAILS: "1" };

  lth(repo, env, "config", "set", "tracker", "tool:standin");

  assert.match(lth(repo, ro, "work", "start", "7").json.data.warning, /run lth work start 7 again/);

  const again = lth(repo, env, "work", "start", "7");
  const log = readFileSync(
    join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "tasks", "7", "events.jsonl"),
    "utf8",
  );

  assert.equal(again.json.data.warning, undefined);
  assert.equal(again.json.data.task.issueStatus, "in-progress");
  assert.match(log, /"event":"status","status":"in-progress"/);
  assert.equal(lth(repo, env, "work", "start", "7").json.data.task.issueStatus, "in-progress");
});

test("resume finds the task of the branch even when its id holds a dash", (t) => {
  const { env, repo } = setup(t);
  const ext = { ...env, STANDIN_ID: "ABC-12" };

  lth(repo, ext, "config", "set", "tracker", "tool:standin");

  const started = lth(repo, ext, "work", "start", "ABC-12");

  assert.equal(started.code, 0, JSON.stringify(started.json));
  assert.equal(lth(repo, ext, "resume").json.data.task.issue, "ABC-12");
});

test("starting again does not move back an issue whose task went past building", (t) => {
  const { env: base, repo, home } = setup(t);
  // The stand-in's issue is the user's own here, so its criteria can be checked.
  const env = { ...base, STANDIN_AUTHOR: "standin-user" };
  const ro = { ...env, STANDIN_STATUS_FAILS: "1" };

  lth(repo, env, "config", "set", "tracker", "tool:standin");
  lth(repo, ro, "work", "start", "7");

  lth(repo, env, "judge", "criteria", "7");
  for (const s of ["aligned", "building", "built", "delivering", "in_review"]) lth(repo, env, "work", "move", "7", s);

  const again = lth(repo, env, "work", "start", "7");
  const log = readFileSync(
    join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "tasks", "7", "events.jsonl"),
    "utf8",
  );

  assert.equal(again.code, 0);
  assert.equal(again.json.data.task.issueStatus, undefined);
  assert.doesNotMatch(log, /"event":"status","status"/);
});

test("a read-only tracker is never asked to move the issue, and the user is told to do it by hand", (t) => {
  const { env, repo, home } = setup(t);
  const ro = { ...env, STANDIN_READONLY: "1", FAKE_TOOL_LOG: join(home, "tool.log") };

  lth(repo, ro, "config", "set", "tracker", "tool:standin");

  const r = lth(repo, ro, "work", "start", "7");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.match(r.json.data.warning, /read-only, so move the issue to in-progress by hand/);
  assert.doesNotMatch(readFileSync(join(home, "tool.log"), "utf8"), /issue\.status/);
});

test("a branch pattern that gives a name git refuses starts nothing; a good one names the branch", (t) => {
  const { env, repo, taskDir } = setup(t);

  lth(repo, env, "config", "set", "git.branch", "cc..{slug}_{ticket}");

  const refused = lth(repo, env, "work", "start", "6");

  assert.equal(refused.code, 1);
  assert.match(refused.json.error ?? "", /not a branch name git takes/);
  assert.ok(!existsSync(join(taskDir, "state.json")), "no task was made");

  lth(repo, env, "config", "set", "git.branch", "{type}-{ticket}");
  assert.equal(lth(repo, env, "work", "start", "6").json.data.task.branch, "feat-6");
});
