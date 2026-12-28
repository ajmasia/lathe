import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, lth } from "./helpers.ts";
import { BODY, setup } from "./cycle.ts";
import { cycle } from "./harness.ts";

/** The build and deliver skills, walked command by command on a scratch repo with the stand-ins. */

const skills = join(import.meta.dirname, "..", "skills");
const text = ["build", "deliver"].map((s) => readFileSync(join(skills, s, "SKILL.md"), "utf8")).join("\n");

/** Where a command first shows in the two skills, read in order: build, then deliver. */
const at = (command: string) => {
  const i = text.indexOf("`" + command);

  assert.ok(i >= 0, `the skills name ${command}`);

  return i;
};

test("the build and deliver skills, followed in order, take an aligned task to a closed issue", (t) => {
  const { env, repo, home } = setup(t);
  const stateFile = env.FAKE_GH_STATE!;
  const gh = () => JSON.parse(readFileSync(stateFile, "utf8"));
  const run = (...args: string[]) => lth(repo, env, ...args);

  // The grill's part: the task started, its criteria checked, aligned.
  run("work", "start", "6");
  run("judge", "criteria", "6");
  run("work", "move", "6", "aligned");

  // The skills name their commands in the order the walk runs them.
  const order = [
    "lth resume",
    "lth work move <id> building",
    "lth review <id>` gives the change's risk tier",
    "--lens <lens>",
    "lth judge <id>",
    "lth work push",
    "lth pr create",
    "lth pr checks",
    "lth work close",
    "lth work done",
  ].map(at);

  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );

  // Build, 1: resume says aligned, and the task moves to building.
  const resumed = run("resume", "6");

  assert.equal(resumed.json.data.task.state, "aligned");
  assert.equal(run("work", "move", "6", "building").code, 0);

  // Build, 2: a commit per criterion, the evidence in the work file resume names, then built.
  writeFileSync(join(repo, "a.txt"), "hello world\n");
  git(repo, env, "add", "a.txt");
  git(repo, env, "commit", "-q", "-m", "feat(forge): a");

  const work = resumed.json.data.files.work as string;

  writeFileSync(work, readFileSync(work, "utf8").replace("## Evidence", "## Evidence\n\nIt ships: node --test passed."));
  assert.match(run("resume", "6").json.data.evidence, /It ships/);
  assert.equal(run("work", "move", "6", "built").code, 0);

  // Build, 3 and 4: the lenses the tier names (every file is sensitive here: tier 2), then the judge
  // once, clean on the same commit.
  const plan = run("review", "6");

  assert.equal(plan.code, 0, JSON.stringify(plan.json));
  assert.deepEqual(plan.json.data.lenses, ["code", "security"]);

  for (const lens of plan.json.data.lenses) assert.equal(run("review", "6", "--lens", lens).code, 0, lens);

  const judged = run("judge", "6");

  assert.equal(judged.code, 0, JSON.stringify(judged.json));

  // Deliver, 1: the push goes through the scanner.
  assert.equal(run("work", "push").code, 0);

  // Deliver, 2: the preview, then the pull request with the approved hash.
  const body = join(home, "pr.md");

  writeFileSync(body, BODY.replace(/## Risk[\s\S]*$/, ""));

  const preview = run("pr", "create", "--title", "feat(forge): ship", "--body-file", body);

  assert.equal(preview.code, 3);
  assert.ok(preview.json.data.hash);
  assert.equal(gh().pulls, undefined, "nothing opened before the user's OK");

  const opened = run("pr", "create", "--title", "feat(forge): ship", "--body-file", body, "--approve", preview.json.data.hash);

  assert.equal(opened.code, 0, JSON.stringify(opened.json));
  assert.equal(opened.json.data.task.state, "in_review");

  // Deliver, 3: CI green.
  const state = gh();

  state.checkRuns = { ["f".repeat(40)]: [{ name: "test", status: "completed", conclusion: "success" }] };
  writeFileSync(stateFile, JSON.stringify(state));

  const checks = lth(repo, { ...env, LTH_POLL_MS: "200" }, "pr", "checks", "6", "--wait", "--timeout", "5");

  assert.equal(checks.code, 0, JSON.stringify(checks.json));
  assert.equal(checks.json.data.state, "green");

  // Deliver, 4: close refuses before the merge; after it, the summary's preview, then the close.
  const summary = join(home, "summary.md");

  writeFileSync(summary, "Shipped: both criteria met, the review clean.\n");

  const early = run("work", "close", "6", "--summary-file", summary);

  assert.equal(early.code, 3);
  assert.match(early.json.error ?? "", /not merged/);
  assert.equal(early.json.data?.hash, undefined, "no summary preview before the merge");
  assert.equal(gh().issues["owner/repo#6"].state, "open", "never closed before the merge");

  const merged = gh();

  merged.pulls["owner/repo"][0].state = "closed";
  merged.pulls["owner/repo"][0].merged = true;
  writeFileSync(stateFile, JSON.stringify(merged));

  assert.equal(run("config", "--user", "set", "notify.command", "none").code, 0);

  const noticed = run("status", "--wait", "--timeout", "0");

  assert.equal(noticed.json.data?.waits?.[0]?.reason, "merged", JSON.stringify(noticed.json));

  const closing = run("work", "close", "6", "--summary-file", summary);

  assert.equal(closing.code, 3);

  const closed = run("work", "close", "6", "--summary-file", summary, "--approve", closing.json.data.hash);

  assert.equal(closed.code, 0, JSON.stringify(closed.json));
  assert.equal(closed.json.data.task, "done");
  assert.equal(gh().issues["owner/repo#6"].state, "closed");

  // A task with no worktree has nothing for done to remove.
  assert.match(run("work", "done", "6").json.error ?? "", /no worktree/);
});

test("a CI failure this change caused goes back through build, the review and the judge, to the same pull request", (t) => {
  const c = cycle(t);

  // The lenses of its tier (both here: every file is sensitive), then the judge, as the fix loop says.
  const reviewAndJudge = () => {
    for (const lens of ["code", "security"] as const) assert.equal(c.review(lens).code, 0, lens);

    assert.equal(c.judge().code, 0);
  };

  c.ready();

  const { hash } = c.pr().data;

  assert.equal(c.pr({ approve: hash }).code, 0);

  // The deliver skill's steps for a failure, in the order it names them.
  const ci = text.slice(text.indexOf("`failing`"));
  const steps = [
    "lth work move <id> building",
    "lth work move <id> built",
    "the tier's lenses, then the judge",
    "lth work push",
    "lth pr create",
  ].map((s) => ci.replace(/\s+/g, " ").indexOf(s.startsWith("lth") ? "`" + s : s));

  assert.ok(
    steps.every((i) => i >= 0),
    JSON.stringify(steps),
  );
  assert.deepEqual(
    steps,
    [...steps].sort((a, b) => a - b),
  );

  // In review, the judge and the review refuse: the task goes back to building first.
  assert.equal(c.judge().code, 3);
  assert.equal(c.move("6", "building").code, 0);

  c.commit("a.txt", "hello again\n", "fix(forge): what CI found");

  assert.equal(c.move("6", "built").code, 0);
  reviewAndJudge();
  assert.equal(c.push().code, 0);

  const again = c.pr();

  assert.equal(again.code, 0, JSON.stringify(again));
  assert.equal(again.data.created, false);
  assert.equal(again.data.task.state, "in_review");
  assert.equal(c.mem.pulls.length, 1, "the same pull request");
});

test("the skills go on from every state they send a task back to, and fix a scanner finding in its own commit", () => {
  const start = text.slice(text.indexOf("## 1. Start"), text.indexOf("## 2."));

  assert.match(start, /`built` or `delivering`[^\n]*review, section 3/);
  assert.match(text, /A finding stops it[^:\n]*: take the text out of the commit that added it \(amend it/);
  assert.match(text, /`none`: /);
  assert.match(text, /comes as a preview: show it; after their OK, run it again with `--approve <hash>`/);
});
