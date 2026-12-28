import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testChangedOf, testTask } from "../src/testrun.ts";
import { resumeTask } from "../src/work.ts";
import { call, cycle } from "./harness.ts";
import { git } from "./helpers.ts";

test("lth test runs commands.test in the task's checkout and records its HEAD, exit code and summary outside the repo", (t) => {
  const c = cycle(t);

  c.built();
  c.config("commands.test", "echo first line; echo ran in $(pwd); echo pass 3");

  const green = call(() => testTask("6", c.repo));
  const recorded = JSON.parse(readFileSync(join(c.dir(), "test-run.json"), "utf8"));

  assert.equal(green.code, 0, JSON.stringify(green));
  assert.equal(recorded.head, c.head());
  assert.equal(recorded.exit, 0);
  assert.equal(recorded.command, "echo first line; echo ran in $(pwd); echo pass 3");
  assert.match(recorded.summary, /pass 3/);
  assert.match(recorded.summary, new RegExp(`ran in ${c.repo}`));
  assert.deepEqual(green.data, recorded);
  assert.match(c.events(), /"event":"tested"/);
  assert.equal(existsSync(join(c.repo, "test-run.json")), false, "nothing in the repo");

  // A red run is recorded too, with its exit code and what it printed on stderr, and the answer says to fix it.
  c.config("commands.test", "echo fail 1 >&2; exit 2");

  const red = call(() => testTask("6", c.repo));

  assert.equal(red.code, 3);
  assert.equal(red.data.exit, 2);
  assert.match(red.data.summary, /fail 1/);
  assert.equal(JSON.parse(readFileSync(join(c.dir(), "test-run.json"), "utf8")).exit, 2);
});

test("lth test records nothing for a run that moved HEAD, and refuses without a test command", (t) => {
  const c = cycle(t);

  c.built();
  c.config("commands.test", "git commit -q --allow-empty -m moved");

  const moved = call(() => testTask("6", c.repo));

  assert.equal(moved.code, 3);
  assert.equal(existsSync(join(c.dir(), "test-run.json")), false);

  c.config("commands.test", "");
  assert.equal(call(() => testTask("6", c.repo)).code, 3);
});

test("lth test records nothing for a run that changed tracked files, or one that did not finish in time", (t) => {
  const c = cycle(t);

  c.built();
  c.config("commands.test", "echo rewritten >> a.txt");
  assert.equal(call(() => testTask("6", c.repo)).code, 3);
  assert.equal(existsSync(join(c.dir(), "test-run.json")), false, "a run that rewrote the commit's files");
  git(c.repo, c.env, "checkout", "a.txt");

  c.config("commands.test", "sleep 5; echo pass 3");

  const slow = call(() => testTask("6", c.repo, { ...process.env, LTH_TEST_TIMEOUT_MS: "300" }));

  assert.equal(slow.code, 3);
  assert.match(String(slow.error), /test\.timeout/, "names the setting to raise");
  assert.equal(existsSync(join(c.dir(), "test-run.json")), false, "a run that did not finish");
});

test("commands.test_changed reaches lth resume and the judge with the task's base filled in", (t) => {
  const c = cycle(t);

  c.built();

  const resumed = () => call(() => resumeTask("6", c.repo)).data;

  assert.equal(resumed().testChanged, undefined, "not set: the whole suite, as before");
  assert.equal(resumed().testChangedUnusable, undefined);

  c.config("commands.test_changed", "node --test --since={base} --again={base}");

  const filled = "node --test --since=origin/main --again=origin/main";

  assert.equal(resumed().testChanged, filled, "the remote's base, where the change's diff starts");
  assert.equal(c.judge().code, 0);
  assert.deepEqual(c.inputs().find((i) => i.kind === "judge").tests, ["node --test", filled]);

  // Without the remote's branch, the local one; a command that names no base is given as written.
  git(c.repo, c.env, "update-ref", "-d", "refs/remotes/origin/main");
  assert.equal(resumed().testChanged, "node --test --since=main --again=main");
  c.config("commands.test_changed", "node --test a.test.ts");
  assert.equal(resumed().testChanged, "node --test a.test.ts");
});

test("a base a shell would read as code, or one that is not here, never fills commands.test_changed", (t) => {
  const c = cycle(t);

  c.built();
  c.config("commands.test_changed", "run {base}");

  // git takes this as a branch's name, and a shell would run it.
  const base = "x$(id)";

  git(c.repo, c.env, "branch", base);

  for (const name of [base, "gone"]) {
    const given = testChangedOf(c.repo, name);

    assert.equal(given.command, undefined, name);
    assert.ok(given.problem, `${name}: it says why`);
  }

  writeFileSync(join(c.dir(), "state.json"), JSON.stringify({ ...c.state(), base }));

  const resumed = call(() => resumeTask("6", c.repo)).data;

  assert.equal(resumed.testChanged, undefined);
  assert.ok(resumed.testChangedUnusable);
});
