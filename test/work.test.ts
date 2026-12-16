import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setValue, updateRepoConfig } from "../src/config.ts";
import type { RawIssue, Tracker } from "../src/contract.ts";
import { checkCriteria } from "../src/judge.ts";
import { taskDir } from "../src/task.ts";
import { moveCommand, resumeTask, startTask } from "../src/work.ts";
import { ask, call, memHub, REPO_ID, useHome } from "./harness.ts";
import { git, isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

const BODY = "## What\nx\n\n## Criteria\n- [ ] It starts.\n- [ ] It resumes.\n\n## Check\ny";

const issue = (id = "6"): RawIssue => ({
  id,
  title: "GitHub on the contract",
  url: `https://github.com/owner/repo/issues/${id}`,
  state: "open",
  author: "jroe",
  labels: ["type/feature", "status/ready-for-agent", "area/core"],
  body: BODY,
  comments: [],
});

/** In-process: a repo with a GitHub origin and the user's own issue in an in-memory tracker. */
function setup(t: T, issues: RawIssue[] = [issue()]) {
  const { env } = useHome(t);
  const mem = memHub(issues);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const config = (key: string, value: string) => updateRepoConfig(REPO_ID, (doc) => setValue(doc, key, value));

  config("git.base", "main");

  const dir = (n = "6") => taskDir(REPO_ID, n);
  const events = (n = "6") =>
    readFileSync(join(dir(n), "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  const start = (n = "6", tracker: Tracker = mem.hub) => call(() => startTask(tracker, n, repo));
  const criteria = (n = "6") => call(() => checkCriteria(mem.hub, n, repo, ask));
  const move = (n: string, ...states: string[]) => states.map((s) => call(() => moveCommand(n, s, repo, () => mem.hub))).at(-1)!;
  const resume = (n?: string) => call(() => resumeTask(n, repo));

  /** The same tracker, its move to in progress failing. */
  const failing: Tracker = {
    ...mem.hub,
    setStatus: () => {
      throw new Error("the tracker is down");
    },
  };

  return { env, repo, mem, config, dir, events, start, criteria, move, resume, failing };
}

test("starting a task again keeps its files and switches back to its branch", (t) => {
  const { env, repo, dir, start } = setup(t);

  start();
  writeFileSync(join(dir(), "work.md"), "# mine\n");
  git(repo, env, "switch", "-q", "main");

  const r = start();

  assert.equal(r.code, 0);
  assert.equal(r.data.created, false);
  assert.equal(readFileSync(join(dir(), "work.md"), "utf8"), "# mine\n");
  assert.equal(git(repo, env, "branch", "--show-current"), "feat/6-github-on-the-contract");
});

test("a task is moved only through lth work move, each move checked", (t) => {
  const { events, start, criteria, move } = setup(t);

  start();
  criteria();
  assert.equal(move("6", "aligned").data.task.state, "aligned");

  const refused = move("6", "done");

  assert.equal(refused.code, 3);
  assert.match(refused.hint ?? "", /building, blocked/);
  assert.deepEqual(
    events().map((e) => e.event),
    ["started", "status", "criteria-checked", "moved"],
  );
});

test("the grill skill reads the task before moving it, and the answers are the ones it expects", (t) => {
  const { start, criteria, move, resume } = setup(t);
  const grill = readFileSync(join(import.meta.dirname, "..", "skills", "grill", "SKILL.md"), "utf8");

  assert.match(grill, /`lth resume <id>`, and move it only from `new`/);
  assert.match(grill, /`lth work move <id> aligned`/);

  // Not started yet: the skill tells the user to start it.
  const missing = resume("6");

  assert.equal(missing.code, 3);
  assert.match(missing.error ?? "", /no task for 6/);
  assert.match(missing.hint ?? "", /lth work start 6/);
  assert.match(grill, /`no task for <id>`[^]*`lth work start <id>`/);

  // Started: new, so the skill moves it.
  start();

  assert.equal(resume("6").data.task.state, "new");
  criteria();
  assert.equal(move("6", "aligned").data.task.state, "aligned");

  // Gone further: the skill leaves it; a move back would be refused anyway.
  move("6", "building");
  criteria();
  assert.equal(move("6", "aligned").code, 3);
  assert.match(grill, /Any other state \(already aligned or further on\): say so and leave the task where it is/);
});

test("a task blocked after it was aligned would be unblocked by a move to aligned, so the skill never moves a blocked task", (t) => {
  const { start, criteria, move, resume } = setup(t);
  const grill = readFileSync(join(import.meta.dirname, "..", "skills", "grill", "SKILL.md"), "utf8");

  start();
  criteria();
  move("6", "aligned", "blocked");

  // What the skill reads: blocked. The move it must not run would succeed and drop the block.
  assert.equal(resume("6").data.task.state, "blocked");
  criteria();
  assert.equal(move("6", "aligned").data.task.state, "aligned");
  assert.match(grill, /`blocked`: what blocks it is the user's to solve; never move it yourself/);
});

test("resume on a fresh task gives the state's next step, not the template's placeholders", (t) => {
  const { start, resume } = setup(t);

  start();

  const r = resume();

  assert.equal(r.data.evidence, "");
  assert.match(r.data.next, /align the task with the user/);
});

test("a task does not start over uncommitted changes", (t) => {
  const { env, repo, dir, start } = setup(t);

  writeFileSync(join(repo, "a.txt"), "a");
  git(repo, env, "add", "a.txt");

  const r = start();

  assert.equal(r.code, 1);
  assert.ok(!existsSync(join(dir(), "state.json")), "no task was made");
  assert.equal(git(repo, env, "branch", "--show-current"), "main");
});

test("a tracker that fails to move the issue leaves the task started with a warning, and starting again retries it", (t) => {
  const { mem, events, start, failing } = setup(t);
  const r = start("6", failing);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.created, true);
  assert.match(r.data.warning, /run lth work start 6 again/);
  assert.equal(r.data.task.issueStatus, undefined);
  assert.ok(events().some((e) => e.event === "status-failed"));

  const again = start();

  assert.equal(again.data.warning, undefined);
  assert.equal(again.data.task.issueStatus, "in-progress");
  assert.deepEqual(mem.statuses, [{ id: "6", status: "in-progress" }]);
  assert.ok(events().some((e) => e.event === "status" && e.status === "in-progress"));

  assert.equal(start().data.task.issueStatus, "in-progress");
  assert.equal(mem.statuses.length, 1, "a move that went through is not made again");
});

test("starting again does not move back an issue whose task went past building", (t) => {
  const { mem, events, start, criteria, move, failing } = setup(t);

  start("6", failing);
  criteria();
  move("6", "aligned", "building", "built", "delivering", "in_review");

  const again = start();

  assert.equal(again.code, 0);
  assert.equal(again.data.task.issueStatus, undefined);
  assert.deepEqual(mem.statuses, []);
  assert.ok(!events().some((e) => e.event === "status"));
});

test("resume finds the task of the branch even when its id holds a dash", (t) => {
  const { start, resume } = setup(t, [issue("ABC-12")]);

  assert.equal(start("ABC-12").code, 0);
  assert.equal(resume().data.task.issue, "ABC-12");
});

test("a read-only tracker is never asked to move the issue, and the user is told to do it by hand", (t) => {
  const { mem, events, start } = setup(t);
  const r = start("6", { ...mem.hub, readOnly: true });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.match(r.data.warning, /move the issue to in-progress by hand/);
  assert.deepEqual(mem.statuses, []);
  assert.ok(events().some((e) => e.event === "status-skipped"));
});

test("a branch pattern that gives a name git refuses starts nothing; a good one names the branch", (t) => {
  const { dir, config, start } = setup(t);

  config("git.branch", "cc..{slug}_{ticket}");

  const refused = start();

  assert.equal(refused.code, 1);
  assert.ok(!existsSync(join(dir(), "state.json")), "no task was made");

  config("git.branch", "{type}-{ticket}");
  assert.equal(start().data.task.branch, "feat-6");
});

/** Through lth: a repo on the fake gh, whose issue 6 is the user's own. */
function lthSetup(t: T) {
  const home = tempDir(t);
  const state = ghState(1);

  state.issues["owner/repo#6"].labels = ["type/feature", "status/ready-for-agent", "area/core"];
  state.issues["owner/repo#6"].user = "jroe";
  state.issues["owner/repo#6"].body = BODY;

  const s = standIns(t, state);
  const env = withStandIns(isolatedEnv(home), s);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");

  lth(repo, env, "config", "set", "git.base", "main");

  const labels = () => (JSON.parse(readFileSync(s.stateFile, "utf8")) as ReturnType<typeof ghState>).issues["owner/repo#6"].labels;
  const dir = join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "tasks", "6");

  return { home, env, repo, labels, dir };
}

test("the whole cycle through lth: a task started outside the repo on GitHub, moved, and resumed by a new process from its files", (t) => {
  const { env, repo, labels, dir } = lthSetup(t);
  const r = lth(repo, env, "work", "start", "6");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.data.task.branch, "feat/6-github-on-the-contract");
  assert.equal(r.json.data.task.state, "new");
  assert.equal(git(repo, env, "branch", "--show-current"), "feat/6-github-on-the-contract");
  assert.deepEqual(labels(), ["type/feature", "area/core", "status/in-progress"]);

  for (const f of ["work.md", "state.json", "events.jsonl"]) assert.ok(existsSync(join(dir, f)), f);

  assert.match(readFileSync(join(dir, "work.md"), "utf8"), /## Criteria\n\n- \[ \] It starts\.\n- \[ \] It resumes\./);
  assert.equal(git(repo, env, "status", "--porcelain", "--ignored"), "", "nothing in the repo");

  lth(repo, env, "judge", "criteria", "6");
  assert.equal(lth(repo, env, "work", "move", "6", "aligned").code, 0);
  assert.equal(lth(repo, env, "work", "move", "6", "done").code, 3, "a move not allowed is refused");
  lth(repo, env, "work", "move", "6", "building");

  const work = readFileSync(join(dir, "work.md"), "utf8")
    .replace("- [ ] It starts.", "- [x] It starts.")
    .replace("<per criterion: the command and what it showed, or `not run` and why>", "It starts: lth work start 6 exit 0.")
    .replace("<the single next step>", "Write the resume test.");

  writeFileSync(join(dir, "work.md"), work);

  // A new process, with nothing but the files: the branch names the task.
  const resumed = lth(repo, env, "resume");

  assert.equal(resumed.code, 0, JSON.stringify(resumed.json));
  assert.equal(resumed.json.data.task.state, "building");
  assert.deepEqual(resumed.json.data.criteria, [
    { text: "It starts.", met: true },
    { text: "It resumes.", met: false },
  ]);
  assert.equal(resumed.json.data.evidence, "It starts: lth work start 6 exit 0.");
  assert.equal(resumed.json.data.next, "Write the resume test.");
  assert.match(resumed.json.data.step, /lth work move 6 built/);
});

test("through lth, a read-only tool adapter is never asked to move the issue", (t) => {
  const { home, env, repo } = lthSetup(t);
  const ro = { ...env, STANDIN_READONLY: "1", FAKE_TOOL_LOG: join(home, "tool.log") };

  lth(repo, ro, "config", "set", "tracker", "tool:standin");

  const r = lth(repo, ro, "work", "start", "7");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.match(r.json.data.warning, /read-only, so move the issue to in-progress by hand/);
  assert.doesNotMatch(readFileSync(join(home, "tool.log"), "utf8"), /issue\.status/);
});
