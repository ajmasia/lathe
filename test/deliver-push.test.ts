import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, lth } from "./helpers.ts";
import { BODY as CYCLE_BODY, built } from "./cycle.ts";
import { cycle } from "./harness.ts";
import { allowScanTime } from "../src/outbound.ts";
import { BRANCH, RISK, SHA } from "./harness-deliver.ts";

test("the whole cycle through lth: pushed, previewed, opened, CI green, closed after the merge", (t) => {
  const { env, repo, home, preview, review } = built(t);
  const gh = () => JSON.parse(readFileSync(env.FAKE_GH_STATE!, "utf8"));
  const save = (state: unknown) => writeFileSync(env.FAKE_GH_STATE!, JSON.stringify(state));

  // A rewritten branch goes up only with --force.
  git(repo, env, "commit", "-q", "--amend", "-m", "feat(forge): a, reworded");
  assert.equal(lth(repo, env, "work", "push").code, 3);
  assert.equal(lth(repo, env, "work", "push", "--force").code, 0);

  lth(repo, env, "judge", "6");

  // The agent's own attribution line is refused before any preview.
  review();

  const attributed = join(home, "attributed.md");

  writeFileSync(attributed, CYCLE_BODY + "\nGenerated with [Claude Code](https://claude.com)\n");

  const refused = lth(repo, env, "pr", "create", "--title", "feat(forge): ship", "--body-file", attributed);

  assert.equal(refused.code, 3);
  assert.equal(refused.json.data.hash, undefined, "no preview");
  assert.match(refused.json.data.problems.join("\n"), /AI attribution/);

  const shown = preview();

  assert.equal(shown.code, 3, JSON.stringify(shown.json));

  const opened = lth(
    repo,
    env,
    "pr",
    "create",
    "--title",
    "feat(forge): ship",
    "--body-file",
    join(home, "pr.md"),
    "--approve",
    shown.json.data.hash,
  );

  assert.equal(opened.code, 0, JSON.stringify(opened.json));
  assert.equal(opened.json.data.task.state, "in_review");
  assert.equal(gh().pulls["owner/repo"][0].body, CYCLE_BODY + RISK("a.txt"));
  assert.deepEqual(gh().pulls["owner/repo"][0].assignees, ["jroe"]);

  // --wait keeps waiting while no check has started, up to --timeout.
  const started = Date.now();

  assert.equal(lth(repo, { ...env, LTH_POLL_MS: "200" }, "pr", "checks", "--wait", "--timeout", "1").json.data.state, "none");
  assert.ok(Date.now() - started >= 800, "it waited");

  const state = gh();

  state.checkRuns = { [SHA]: [{ name: "test", status: "completed", conclusion: "success" }] };
  save(state);

  assert.equal(lth(repo, env, "pr", "checks").json.data.state, "green");

  // A tracker-only external adapter is never asked as a forge: GitHub still answers for the remote.
  const ext = { ...env, STANDIN_CONTRACTS: "tracker", STANDIN_ID: "6" };

  lth(repo, ext, "config", "set", "tracker", "tool:standin");
  assert.equal(lth(repo, ext, "pr", "checks", "6").json.data.pr.number, "100");
  lth(repo, env, "config", "set", "tracker", "github");
  assert.equal(lth(repo, env, "work", "close", "6").code, 3, "not merged yet");

  const merged = gh();

  Object.assign(merged.pulls["owner/repo"][0], { state: "closed", merged: true });
  save(merged);

  const closed = lth(repo, env, "work", "close", "6");

  assert.equal(closed.code, 0, JSON.stringify(closed.json));
  assert.equal(closed.json.data.task, "done");
  assert.equal(gh().issues["owner/repo#6"].state, "closed");
});

test("lth work push pushes the task's branch with its upstream and moves a built task to delivering", (t) => {
  const c = cycle(t);

  c.built();

  const r = c.push();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.task.state, "delivering");
  assert.equal(r.data.behind, 0);
  assert.equal(git(c.bare, c.env, "rev-parse", BRANCH), c.head());
  assert.equal(git(c.repo, c.env, "rev-parse", "--abbrev-ref", `${BRANCH}@{upstream}`), `origin/${BRANCH}`);
});

test("a push the scanner stops publishes nothing and says what it found", (t) => {
  const c = cycle(t);

  c.built();
  c.commit("b.txt", `see ${c.home}/notes.txt\n`, "chore: b");

  const r = c.push();

  assert.equal(r.code, 3);
  assert.match(r.error ?? "", /home path/, "what the user must take out");
  assert.equal(c.state().state, "built");
  assert.throws(() => git(c.bare, c.env, "rev-parse", BRANCH));
});

test("a finding on another task's branch does not stop the push of this one", (t) => {
  const c = cycle(t);

  c.built();
  git(c.repo, c.env, "switch", "-q", "-c", "feat/7-other", "main");
  c.commit("b.txt", `see ${c.home}/notes.txt\n`, "chore: b");
  git(c.repo, c.env, "switch", "-q", BRANCH);

  const r = c.push();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(git(c.bare, c.env, "rev-parse", BRANCH), c.head());
});

test("a push is refused, never left unchecked, while the settings folders disagree on the scanner's lists", (t) => {
  const c = cycle(t);

  c.built();

  for (const [folder, words] of [
    ["lathe", "Project Heron"],
    ["lth", "Project Falcon"],
  ]) {
    const dir = join(c.home, ".config", folder!, "scanner");

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "words"), words + "\n");
  }

  const r = c.push();

  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /scanner\/words/);
  assert.equal(git(c.bare, c.env, "branch", "--list", BRANCH), "");
});

test("a rewritten branch is pushed only with --force, as a lease", (t) => {
  const c = cycle(t);

  c.built();
  c.push();
  git(c.repo, c.env, "commit", "-q", "--amend", "-m", "feat(forge): a, amended");

  const plain = c.push();

  assert.equal(plain.code, 3);
  assert.match(plain.hint ?? "", /lth work push .*--force/);
  assert.notEqual(git(c.bare, c.env, "rev-parse", BRANCH), c.head());
  assert.equal(c.push(true).code, 0);
  assert.equal(git(c.bare, c.env, "rev-parse", BRANCH), c.head());
});

test("a push a server hook refuses keeps git's reason, not a rewrite hint", (t) => {
  const c = cycle(t);

  c.built();
  writeFileSync(join(c.bare, "hooks", "pre-receive"), "#!/bin/sh\necho 'policy: no pushes today' >&2\nexit 1\n", { mode: 0o755 });

  const r = c.push();

  assert.equal(r.code, 1, JSON.stringify(r));
  assert.doesNotMatch(r.hint ?? "", /--force/);
});

test("a branch behind its base is pushed and reported as behind", (t) => {
  const c = cycle(t);

  c.built();
  // The base moves on the remote while the task is built.
  git(c.repo, c.env, "switch", "-q", "main");
  git(c.repo, c.env, "commit", "-q", "--allow-empty", "-m", "chore: elsewhere");
  git(c.repo, c.env, "push", "-q", "origin", "main");
  git(c.repo, c.env, "fetch", "-q", c.bare, "main:refs/remotes/origin/main");
  git(c.repo, c.env, "reset", "-q", "--hard", "HEAD~1");
  git(c.repo, c.env, "switch", "-q", BRANCH);

  const r = c.push();

  assert.equal(r.code, 0);
  assert.equal(r.data.behind, 1);
  assert.ok(r.data.note);
});

test("a push with more unpushed commits than the scanner reads goes ahead with a warning and an event", (t) => {
  // 200 commits take more than a real push's 6 s on a loaded runner: this test is about the cap, not the clock.
  allowScanTime(120_000);
  t.after(() => allowScanTime(0));

  const c = cycle(t);

  c.built();

  // 201 empty commits in one git call.
  const stream = Array.from({ length: 201 }, (_, i) =>
    [
      `commit refs/heads/${BRANCH}`,
      `committer T <t@example.invalid> ${1_700_000_000 + i} +0000`,
      `data <<END`,
      `chore: ${i}`,
      "END",
      i === 0 ? `from ${c.head()}` : "",
      "",
    ].join("\n"),
  ).join("");

  assert.equal(spawnSync("git", ["fast-import", "--quiet"], { cwd: c.repo, input: stream }).status, 0);

  const r = c.push();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.ok(r.data.warning);
  assert.match(c.events(), /scanner-partial/);
});
