import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, lth } from "./helpers.ts";
import { BODY as CYCLE_BODY, built } from "./cycle.ts";
import { call, cycle, issueOf, prBody } from "./harness.ts";
import { ciState, shapeProblems } from "../src/deliver.ts";
import { claude } from "../src/agent/claude.ts";
import { acceptDecisions, openQueued } from "../src/decisions.ts";
import { sendTo } from "../src/orchestrate.ts";
import { LthError } from "../src/output.ts";
import { allowScanTime } from "../src/outbound.ts";
import { appendEvent } from "../src/task.ts";

type T = Parameters<typeof cycle>[0];

/** lth's part of the Risk section, added under the author's own (#38), for a change to these top-level files. */
/** lth's Risk part for files at the top of the repo, which share the `(root)` line. */
const RISK = (...files: string[]) => `\n**Tier 1**: code changes.\n\n- \`(root)\`: ${files.map((f) => `\`${f}\``).join(", ")}\n`;

const BRANCH = "feat/6-github-on-the-contract";

const SHA = "f".repeat(40);

/** Issue 6, and issue 7 to stack on it. */
const twoIssues = () => [issueOf(), { ...issueOf(), id: "7", title: "Stacked work", url: "https://github.com/owner/repo/issues/7" }];

/** A task in review, its pull request opened by lth. */
function inReview(t: T) {
  const c = cycle(t, twoIssues());

  c.ready();

  const { hash } = c.pr().data;

  assert.equal(c.pr({ approve: hash }).code, 0);

  const merge = (base?: string) => Object.assign(c.mem.pulls[0]!, { state: "merged" }, base ? { base } : {});

  return { ...c, merge };
}

/** Task 7 stacked on task 6, built, judged, reviewed and pushed: its preview. */
function stackedPreview(c: ReturnType<typeof inReview>, before: () => void = () => undefined) {
  assert.equal(c.start("7", "6").data.task.base, BRANCH);
  before();
  c.commit("c.txt", "c\n");
  c.criteria("7");
  c.move("7", "aligned", "building", "built");
  c.judge({}, "7");
  c.review("code", [], {}, {}, "7");
  c.review("security", [], {}, {}, "7");
  c.push();

  return () => c.pr({ title: "feat(forge): stacked", body: prBody("7") });
}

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

test("lth pr create previews the exact title, description and branch, then opens only that, assigned, and the task is in review", (t) => {
  const c = cycle(t);

  c.ready();

  const preview = c.pr({ title: "feat(forge): delivery" });

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.equal(preview.data.title, "feat(forge): delivery");
  assert.equal(preview.data.body, prBody() + RISK("a.txt"));
  assert.equal(preview.data.head, BRANCH);
  assert.equal(preview.data.base, "main");
  assert.deepEqual(c.mem.pulls, [], "nothing opened by a preview");

  // The repo's own sensitive paths make it tier 2, in the very text the user approves.
  c.config("risk.tier2", "docs/**, *.txt");

  const sensitive = c.pr({ title: "feat(forge): delivery" });

  assert.match(sensitive.data.body, /\*\*Tier 2\*\*: sensitive paths \(risk\.tier2\): a\.txt\./);
  assert.notEqual(sensitive.data.hash, preview.data.hash);
  c.config("risk.tier2", "");

  const opened = c.pr({ title: "feat(forge): delivery", approve: preview.data.hash });

  assert.equal(opened.code, 0, JSON.stringify(opened));
  assert.equal(opened.data.task.state, "in_review");
  assert.equal(opened.data.task.pr, "100");
  assert.equal(c.mem.pulls.length, 1);
  assert.deepEqual((({ title, body, head, base, draft, assignee }) => ({ title, body, head, base, draft, assignee }))(c.mem.pulls[0]!), {
    title: "feat(forge): delivery",
    body: prBody() + RISK("a.txt"),
    head: BRANCH,
    base: "main",
    draft: false,
    assignee: "jroe",
  });
  assert.match(c.events(), /"event":"pr-opened"/);
  assert.equal(c.pr({ title: "feat(forge): delivery" }).data.created, false, "opened once");
  assert.equal(c.mem.pulls.length, 1);
});

test("a description changed after its preview opens nothing", (t) => {
  const c = cycle(t);

  c.ready();

  const { hash } = c.pr().data;
  const r = c.pr({ body: prBody() + "\nOne more line.\n", approve: hash });

  assert.equal(r.code, 3);
  assert.deepEqual(c.mem.pulls, []);
  assert.equal(c.state().state, "delivering");
});

test("a pull request out of lathe's shape is refused before any preview, naming what is missing", (t) => {
  const c = cycle(t);

  c.ready();

  const r = c.pr({ title: "Delivery for lathe", body: "## Problem\nThe need.\n\nGenerated with [Claude Code](https://claude.com)\n" });

  assert.equal(r.code, 3);
  assert.equal(r.data.hash, undefined);
  assert.equal(r.data.problems.length, 6, "the title, three sections, Closes #6 and the attribution");
});

test("a pull request needs its branch pushed first", (t) => {
  const c = cycle(t);

  c.built();
  c.judge();
  c.review("code");
  c.review("security");

  const r = c.pr();

  assert.equal(r.code, 3);
  assert.equal(r.data, undefined);
  assert.match(r.hint ?? "", /lth work push/);
});

test("a pull request preview says so loudly when the scanner itself failed", (t) => {
  const c = cycle(t);
  const bin = join(c.home, "bin");

  c.ready();
  mkdirSync(bin);
  writeFileSync(join(bin, "gitleaks"), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;

  const r = c.pr();

  assert.equal(r.code, 3);
  assert.ok(r.data.hash);
  assert.match(r.data.warning, /the scanner failed/);
});

/** A pull request opened by hand for task 6's branch, carrying what was pushed. */
const byHand = (c: ReturnType<typeof cycle>) =>
  c.mem.pulls.push({
    number: "55",
    url: "u",
    state: "open",
    head: BRANCH,
    base: "main",
    headSha: git(c.repo, c.env, "rev-parse", `refs/remotes/origin/${BRANCH}`),
    title: "t",
    body: "b",
    draft: false,
    assignee: "",
  });

test("an open pull request lth did not open becomes the task's under the same gates, and the task moves to in review", (t) => {
  const c = cycle(t);

  c.built();
  c.push();
  byHand(c);

  const refused = c.pr();

  assert.equal(refused.code, 3);
  assert.match(refused.error ?? "", /the review does not allow it yet/);
  assert.notEqual(c.state().state, "in_review");

  c.review("code");
  c.review("security");
  c.judge();

  const r = c.pr();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.created, false);
  assert.equal(r.data.task.state, "in_review");
  assert.equal(r.data.task.pr, "55");
  assert.equal(c.mem.pulls.length, 1);
  assert.match(c.events(), /pr-adopted/);
});

test("a pull request opened by hand with a criterion the judge could not verify is adopted only with the approved hash", (t) => {
  const c = cycle(t);

  c.built();
  c.judge({ FAKE_JUDGE_VERDICT: "unverifiable" });
  c.review("code");
  c.review("security");
  c.push();
  byHand(c);

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.deepEqual(
    preview.data.unverifiable.map((x: { n: number }) => x.n),
    [1],
  );
  assert.notEqual(c.state().state, "in_review");
  assert.equal(c.pr({ approve: "0".repeat(64) }).code, 3);
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
  assert.equal(c.state().state, "in_review");
});

/** Task 6 in review, back to building for a CI fix: a new commit, built and pushed. */
function ciFix(t: T) {
  const c = inReview(t);

  c.move("6", "building");
  c.commit("b.txt", "b\n", "fix(forge): the failing check");
  c.move("6", "built");
  c.push();

  return c;
}

test("after a CI fix, the open pull request goes back to review only once both lenses and then the judge ran on the new commit", (t) => {
  const c = ciFix(t);

  assert.match(c.pr().error ?? "", /the review does not allow it yet/);
  c.review("code");
  c.review("security");
  assert.match(c.pr().error ?? "", /the judge does not allow it yet/);
  c.judge();

  // Nothing new for the user since the pull request opened: taken as it is.
  const r = c.pr();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.created, false);
  assert.equal(c.state().state, "in_review");
});

test("a decision the review raised after the pull request opened is shown in a preview and needs the approved hash", (t) => {
  const c = ciFix(t);
  const decision = {
    title: "who may read it",
    severity: "P2",
    kind: "decision",
    quote: { path: "a.txt", line: 1, text: "hello world" },
    confirm: "read a.txt",
    scenario: "a reader expects a greeting to the user",
  };

  c.judge();
  c.review("code");
  c.review("security", [decision]);

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.deepEqual(
    preview.data.decisions.map((d: { title: string }) => d.title),
    ["who may read it"],
  );
  assert.equal(preview.data.pr, "100");
  assert.notEqual(c.state().state, "in_review", "not in review before the user's OK");
  assert.equal(c.mem.pulls.length, 1, "nothing opened");

  const adopted = c.pr({ approve: preview.data.hash });

  assert.equal(adopted.code, 0, JSON.stringify(adopted));
  assert.equal(c.state().state, "in_review");

  // Answered once: the same decision after another fix is not asked again.
  c.move("6", "building");
  c.commit("c.txt", "c\n", "fix(forge): another check");
  c.move("6", "built");
  c.push();
  c.judge();
  c.review("code");
  c.review("security");
  assert.equal(c.pr().code, 0);
});

test("answers given on an earlier pull request do not count for a new one opened by hand", (t) => {
  const c = cycle(t);
  const decision = {
    title: "who may read it",
    severity: "P2",
    kind: "decision",
    quote: { path: "a.txt", line: 1, text: "hello world" },
    confirm: "read a.txt",
    scenario: "a reader expects a greeting to the user",
  };

  c.built();
  c.judge();
  c.review("code");
  c.review("security", [decision]);
  c.push();

  const opened = c.pr();

  assert.equal(c.pr({ approve: opened.data.hash }).code, 0, "the decision answered on #100");

  // #100 closed, back to built, and a new pull request opened by hand on the same branch.
  c.mem.pulls[0]!.state = "closed";
  c.move("6", "building", "built");
  byHand(c);

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.deepEqual(
    preview.data.decisions.map((d: { title: string }) => d.title),
    ["who may read it"],
  );
});

test("a task in review with a new commit is not taken back without both lenses and the judge", (t) => {
  const c = inReview(t);

  c.commit("b.txt", "b\n", "fix(forge): pushed while in review");
  c.push();

  const r = c.pr();

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.match(r.error ?? "", /the review does not allow it yet/);
  assert.match(r.hint ?? "", /lth work move 6 building/);
});

test("a task moved to in review by hand still shows a decision raised after its pull request opened", (t) => {
  const c = ciFix(t);

  c.judge();
  c.review("code");
  c.review("security", [
    {
      title: "who may read it",
      severity: "P2",
      kind: "decision",
      quote: { path: "a.txt", line: 1, text: "hello world" },
      confirm: "read a.txt",
      scenario: "a reader expects a greeting to the user",
    },
  ]);
  c.move("6", "in_review");

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.deepEqual(
    preview.data.decisions.map((d: { title: string }) => d.title),
    ["who may read it"],
  );
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
});

test("a task in review is gated on what the pull request carries, not on a commit undone locally", (t) => {
  const c = inReview(t);

  c.commit("b.txt", "b\n", "fix(forge): pushed while in review");
  c.push();
  git(c.repo, c.env, "reset", "-q", "--hard", "HEAD~1");

  const r = c.pr();

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.match(r.error ?? "", /on the remote is not this commit/);
});

test("an open pull request that carries another commit than the one judged is not adopted", (t) => {
  const c = cycle(t);

  c.ready();
  byHand(c);
  c.mem.pulls[0]!.headSha = "a".repeat(40);

  const r = c.pr();

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.match(r.error ?? "", /carries aaaaaaa, not this commit/);
  assert.notEqual(c.state().state, "in_review");
});

test("a task in review whose pull request was closed is told the moves back to built", (t) => {
  const c = inReview(t);

  c.mem.pulls[0]!.state = "closed";

  const r = c.pr();

  assert.equal(r.code, 3);
  assert.equal(c.mem.pulls.length, 1);
  assert.match(r.hint ?? "", /lth work move 6 building, then lth work move 6 built/);
});

test("a stacked task's pull request targets its parent's branch and starts with the parent's pull request", (t) => {
  const c = inReview(t);
  const preview = stackedPreview(c)();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.equal(preview.data.base, BRANCH);
  assert.ok(preview.data.body.startsWith("Stacked on #100: merge it first.\n\n"));
});

test("a stacked task whose parent merged targets where the parent went, with no stacked line", (t) => {
  const c = inReview(t);
  const preview = stackedPreview(c, () => c.merge());

  const r = preview();

  assert.equal(r.data.base, "main");
  assert.equal(r.data.body, prBody("7") + RISK("a.txt", "c.txt"), "against main, the parent's change shows too");

  // As if the parent's own pull request had been retargeted when its parent merged.
  c.merge("trunk");

  assert.equal(preview().data.base, "trunk");
});

/** Task 7 stacked on task 6 with its pull request open, then 6 merged onto `base`. */
function stackedOpen(t: T, base = "main") {
  const c = inReview(t);
  const preview = stackedPreview(c);

  assert.equal(preview().code, 3);
  assert.equal(preview().data.base, BRANCH);
  assert.equal(c.pr({ title: "feat(forge): stacked", body: prBody("7"), approve: preview().data.hash }).code, 0);
  c.merge(base);

  return { ...c, stacked: c.mem.pulls[1]! };
}

test("closing a merged task retargets the pull request stacked on it onto its base, and updates that task's base", (t) => {
  const c = stackedOpen(t);
  const r = c.close();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(c.stacked.base, "main", "the forge was asked to retarget it");
  assert.equal(c.state("7").base, "main");
  assert.deepEqual(r.data.stacked, [{ issue: "7", pr: c.stacked.number, from: BRANCH, to: "main", retargeted: "retargeted" }]);
  assert.match(c.events("7"), /"event":"retargeted"/);
});

test("a stacked pull request the forge already retargeted is left as it is, and a task with none stacked on it changes nothing", (t) => {
  const c = stackedOpen(t);

  c.stacked.base = "develop";

  const r = c.close();

  assert.equal(r.data.stacked[0].retargeted, "already");
  assert.equal(c.state("7").base, "develop", "its task's base follows where the forge moved it (C2-1)");

  const alone = inReview(t);

  alone.merge();

  const plain = alone.close();

  assert.equal(plain.code, 0, JSON.stringify(plain));
  assert.deepEqual(plain.data.stacked, []);
});

test("a retarget the forge refuses leaves the stacked task's base on the merged branch, so closing again retries it", (t) => {
  const c = stackedOpen(t);

  c.mem.hub.retarget = () => {
    throw new LthError("gh failed (HTTP 422)", "try again");
  };

  const r = c.close();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.match(r.data.stacked[0].retargeted, /^not retargeted \(gh failed/);
  assert.equal(c.state("7").base, BRANCH, "its base is not moved (C1-2)");
  assert.equal(c.stacked.base, BRANCH);
});

test("a forge failure on one stacked task does not drop the others' report (C2-3, C3-2)", (t) => {
  const c = stackedOpen(t);

  // Task 8 stacked on 6 too, with no pull request yet.
  c.mem.store.set("8", { ...issueOf(), id: "8", title: "More stacked work", url: "https://github.com/owner/repo/issues/8" });
  assert.equal(c.start("8", "6").code, 0);

  const pullRequest = c.mem.hub.pullRequest;

  c.mem.hub.pullRequest = (head) => {
    if (head === c.stacked.head) throw new LthError("gh did not answer", "try again");

    return pullRequest(head);
  };

  const r = c.close();
  const by = Object.fromEntries(r.data.stacked.map((s: { issue: string }) => [s.issue, s]));

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.match(by["7"].retargeted, /^not retargeted \(gh did not answer/);
  assert.equal(c.state("7").base, BRANCH, "its base stays, so closing again retries it");
  assert.equal(by["8"].retargeted, "no open pull request");
  assert.equal(c.state("8").base, "main", "the other is still moved and reported");
});

test("a compare that fails after the move leaves the rebase unknown, and the move reported (C3-1)", (t) => {
  const c = stackedOpen(t);

  c.mem.hub.compare = () => {
    throw new LthError("gh did not answer", "try again");
  };

  const r = c.close();

  assert.equal(r.data.stacked[0].retargeted, "retargeted");
  assert.match(r.data.stacked[0].rebase, /^unknown: gh did not answer/);
  assert.equal(c.state("7").base, "main");
});

test("a stacked branch behind its new base is said to need a rebase, and nothing is forced", (t) => {
  const c = stackedOpen(t);
  const branch = c.state("7").branch;
  const before = git(c.repo, c.env, "rev-parse", branch);

  const compared: string[] = [];
  const compare = c.mem.hub.compare;

  c.mem.bases.main = { baseSha: "a".repeat(40), behindBy: 2 };
  c.mem.hub.compare = (base, head) => (compared.push(head), compare(base, head));

  const r = c.close();
  const said = r.data.stacked[0];

  assert.deepEqual(compared, [c.stacked.headSha], "the forge compares the pull request's head commit, not a branch name (C1-1)");
  assert.equal(said.rebase.behindBy, 2);
  // From the forge's base, fetched, every name quoted (C1-3, S1-1).
  // From the merged pull request's last commit, not the local branch (C2-2).
  assert.equal(said.rebase.command, `git fetch origin 'main' && git rebase --onto 'origin/main' '${c.mem.pulls[0]!.headSha}' '${branch}'`);
  assert.match(said.rebase.detail, /never forced: push it with --force only on the user's yes/);
  assert.equal(git(c.repo, c.env, "rev-parse", branch), before, "the branch is untouched");
});

test("lth pr checks answers green only when every required check has reported and passed, and only those it requires", (t) => {
  const c = inReview(t);

  c.mem.checks[c.mem.pulls[0]!.headSha] = [{ name: "test", state: "success" }];
  c.mem.required.main = ["test", "e2e"];

  const missing = c.checks();

  assert.equal(missing.code, 3);
  assert.equal(missing.data.state, "missing");
  assert.deepEqual(missing.data.missing, ["e2e"]);
  assert.equal(missing.data.requiredFrom, "branch protection");

  c.mem.checks[c.mem.pulls[0]!.headSha]!.push({ name: "e2e", state: "success" });

  assert.equal(c.checks().code, 0);

  // Required checks come from the repo's config when the forge does not say.
  delete c.mem.required.main;
  c.config("forge.required_checks", "test, build");

  const configured = c.checks();

  assert.equal(configured.data.state, "missing");
  assert.equal(configured.data.requiredFrom, "config");
  assert.deepEqual(configured.data.missing, ["build"]);
});

test("lth pr checks reads required checks from the pull request's own base, even when it moved", (t) => {
  const c = inReview(t);

  c.mem.pulls[0]!.base = "release";
  c.mem.required.release = ["e2e"];
  c.mem.checks[c.mem.pulls[0]!.headSha] = [{ name: "test", state: "success" }];

  const r = c.checks();

  assert.equal(r.data.state, "missing");
  assert.deepEqual(r.data.missing, ["e2e"]);
});

test("lth pr checks --wait waits for a late check, and while none has started, up to the timeout", (t) => {
  const c = inReview(t);

  process.env.LTH_POLL_MS = "100";

  for (const runs of [[], [{ name: "lint", state: "pending" as const }]]) {
    c.mem.checks[c.mem.pulls[0]!.headSha] = runs;

    const started = Date.now();
    const r = c.checks({ wait: true, timeout: 0.4 });

    assert.equal(r.code, 3);
    assert.equal(r.data.state, runs.length === 0 ? "none" : "pending");
    assert.ok(Date.now() - started >= 250, "it waited");
  }
});

test("lth pr checks says, with a failure, that the branch is behind its base: update it, fix nothing", (t) => {
  const c = inReview(t);
  const head = c.mem.pulls[0]!.headSha;

  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  c.mem.bases.main = { baseSha: "c".repeat(40), behindBy: 2 };

  const r = c.checks();

  assert.equal(r.code, 3);
  assert.equal(r.data.state, "failing");
  assert.deepEqual(r.data.base, { branch: "main", behindBy: 2, redOnBase: [] });
  assert.equal(r.data.cause, "stale-base");
  assert.match(r.hint!, /2 commits behind main/);
  assert.match(r.hint!, /fix nothing/);
});

/** The pull request's commit red for `cause`, read by lth pr checks, then a new commit pushed in answer to it. */
function answerRed(c: ReturnType<typeof inReview>, cause: "stale-base" | "unknown" | "red-on-base", n: number) {
  const head = c.mem.pulls[0]!.headSha;
  const base = "c".repeat(40);

  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  c.mem.checks[base] = cause === "red-on-base" ? [{ name: "test", state: "failure" }] : [];
  c.mem.bases.main = { baseSha: base, behindBy: cause === "stale-base" ? 1 : 0 };
  assert.equal(c.checks().data.cause, cause);

  c.commit(`answer-${n}.txt`, `${n}\n`);
  assert.equal(c.push().code, 0);
  c.mem.pulls[0]!.headSha = c.head();
}

/** The task's `pushed` events, in order. */
const pushes = (c: ReturnType<typeof inReview>) =>
  c
    .events()
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((e) => e.event === "pushed");

test("a push that answers a stale-base or a failure of the change is an attempt, recorded with what it answers", (t) => {
  const c = inReview(t);

  answerRed(c, "stale-base", 1);
  answerRed(c, "red-on-base", 2);
  answerRed(c, "unknown", 3);

  const [first, rebase, notOurs, fix] = pushes(c);

  assert.equal(first!.attempt, undefined, "the pull request's first commit is no attempt");
  assert.equal(rebase!.attempt, 1);
  assert.equal(rebase!.answers, "stale-base");
  assert.equal(notOurs!.attempt, undefined, "red on the base too is the user's, not an attempt");
  assert.equal(fix!.attempt, 2);
  assert.equal(fix!.answers, "unknown");
});

test("a push is counted by the cause CI had when it was last read, not the first time", (t) => {
  const c = inReview(t);
  const base = "c".repeat(40);
  let head = c.mem.pulls[0]!.headSha;

  // Red on the base first, then the base is fixed and moves on: the push answers the stale base.
  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  c.mem.checks[base] = [{ name: "test", state: "failure" }];
  c.mem.bases.main = { baseSha: base, behindBy: 0 };
  assert.equal(c.checks().data.cause, "red-on-base");
  c.mem.checks[base] = [];
  c.mem.bases.main = { baseSha: base, behindBy: 1 };
  assert.equal(c.checks().data.cause, "stale-base");
  c.commit("rebased.txt", "r\n");
  c.push();
  assert.equal(pushes(c).at(-1)!.attempt, 1);

  // Read as the change's, run again and red again: the user's, so the push after it is no attempt.
  head = c.mem.pulls[0]!.headSha = c.head();
  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  c.mem.bases.main = { baseSha: base, behindBy: 0 };
  assert.equal(c.checks().data.cause, "unknown");
  // Its rerun, long enough ago for its result to be the latest.
  appendEvent(c.dir(), { event: "ci-rerun", sha: head, runs: 1, at: "2026-01-01T00:00:00Z" });
  assert.equal(c.checks().data.cause, "red-after-rerun");
  c.commit("after-rerun.txt", "a\n");
  c.push();
  assert.equal(pushes(c).at(-1)!.attempt, undefined);
});

test("a push after a red that turned green on a rerun answers no red", (t) => {
  const c = inReview(t);
  const head = c.mem.pulls[0]!.headSha;

  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  c.mem.bases.main = { baseSha: "c".repeat(40), behindBy: 0 };
  assert.equal(c.checks().data.cause, "unknown");
  c.mem.checks[head] = [{ name: "test", state: "success" }];
  assert.equal(c.checks().code, 0);

  c.commit("review.txt", "r\n");
  c.push();
  assert.equal(pushes(c).at(-1)!.attempt, undefined);
});

test("after three attempts that did not turn CI green, lth pr checks hands the task to the user; a green starts again", (t) => {
  const c = inReview(t);

  for (const n of [1, 2, 3]) answerRed(c, "stale-base", n);

  const head = c.mem.pulls[0]!.headSha;

  c.mem.checks[head] = [{ name: "test", state: "failure" }];

  const r = c.checks();

  assert.equal(r.code, 3);
  assert.equal(r.data.cause, "stale-base");
  assert.equal(r.data.attempts, 3);
  assert.match(r.hint!, /hand it to the user/);
  assert.doesNotMatch(r.hint!, /update it onto/);

  // Green on a later commit: the next red starts a new loop.
  c.commit("green.txt", "g\n");
  c.push();
  c.mem.pulls[0]!.headSha = c.head();
  c.mem.checks[c.head()] = [{ name: "test", state: "success" }];
  assert.equal(c.checks().code, 0);

  answerRed(c, "stale-base", 4);
  assert.equal(pushes(c).at(-1)!.attempt, 1);
});

test("lth pr checks says which failing checks are red on the base's last commit too: not this change's", (t) => {
  const c = inReview(t);
  const head = c.mem.pulls[0]!.headSha;
  const base = "c".repeat(40);

  c.mem.checks[head] = [
    { name: "test", state: "failure" },
    { name: "lint", state: "success" },
  ];
  c.mem.checks[base] = [
    { name: "test", state: "failure" },
    { name: "lint", state: "failure" },
  ];
  c.mem.bases.main = { baseSha: base, behindBy: 0 };

  const r = c.checks();

  assert.deepEqual(r.data.base, { branch: "main", behindBy: 0, redOnBase: ["test"] });
  assert.equal(r.data.cause, "red-on-base");
  assert.match(r.hint!, /red on main too/);

  // One failure of its own besides: that one is still to look at.
  c.mem.checks[head]!.push({ name: "e2e", state: "failure" });

  const mixed = c.checks();

  assert.deepEqual(mixed.data.base.redOnBase, ["test"]);
  assert.equal(mixed.data.cause, "unknown");
  assert.match(mixed.hint!, /e2e/);
});

test("lth pr checks says the base is unknown when the forge cannot compare, and still classifies nothing as stale", (t) => {
  const c = inReview(t);

  c.mem.checks[c.mem.pulls[0]!.headSha] = [{ name: "test", state: "failure" }];

  const r = c.checks();

  assert.deepEqual(r.data.base, { branch: "main", behindBy: null, redOnBase: [] });
  assert.equal(r.data.cause, "unknown");
  assert.match(r.hint!, /--rerun/);
});

test("lth pr checks --rerun runs a failure again once per commit; red again goes to the user", (t) => {
  const c = inReview(t);
  const head = c.mem.pulls[0]!.headSha;

  c.mem.checks[head] = [{ name: "test", state: "success" }];

  const green = c.checks({ rerun: true });

  assert.equal(green.code, 3, "nothing failing: nothing to run again");
  assert.deepEqual(c.mem.reruns, []);

  c.mem.checks[head] = [{ name: "test", state: "failure" }];

  const first = c.checks({ rerun: true });

  assert.equal(first.code, 0);
  assert.deepEqual(first.data, { sha: head, runs: 1, next: "lth pr checks 6 --wait" });
  assert.deepEqual(c.mem.reruns, [head]);
  assert.match(c.events(), /"event":"ci-rerun"/);

  // Past the grace the rerun had: the failure read now is the rerun's own.
  const events = c.events().replace(/"at":"[^"]+"(?=,"event":"ci-rerun")/, '"at":"2000-01-01T00:00:00.000Z"');

  writeFileSync(join(c.dir("6"), "events.jsonl"), events);

  const after = c.checks();

  assert.equal(after.data.rerun, true);
  assert.equal(after.data.cause, "red-after-rerun");
  assert.match(after.hint!, /hand it to the user/);

  const again = c.checks({ rerun: true });

  assert.equal(again.code, 3);
  assert.match(again.error!, /already ran again/);
  assert.deepEqual(c.mem.reruns, [head], "never twice on the same commit");
});

test("lth pr checks --wait right after a rerun waits for it instead of reading the old failure, and a rerun can turn green", (t) => {
  const c = inReview(t);
  const head = c.mem.pulls[0]!.headSha;

  process.env.LTH_POLL_MS = "50";
  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  assert.equal(c.checks({ rerun: true }).code, 0);

  // The forge still shows the old failure: the rerun has not started yet.
  const started = Date.now();
  const waiting = c.checks({ wait: true, timeout: 0.4 });

  assert.ok(Date.now() - started >= 300, "it waited for the rerun");
  assert.equal(waiting.data.state, "failing");
  assert.equal(waiting.data.cause, "rerun-starting", "the old failure is not red again yet");
  assert.match(waiting.hint!, /--wait/);
  assert.equal(c.checks().data.cause, "rerun-starting", "nor without a wait");

  const twice = c.checks({ rerun: true });

  assert.equal(twice.code, 3);
  assert.match(twice.hint!, /--wait/, "a second rerun inside the grace points to a wait, not to the user");

  c.mem.checks[head] = [{ name: "test", state: "success" }];

  assert.equal(c.checks({ wait: true, timeout: 5 }).code, 0, "the rerun turned it green");
});

test("lth pr checks --wait with required checks and none started yet waits up to the timeout, never calls them missing", (t) => {
  const c = inReview(t);

  process.env.LTH_POLL_MS = "50";
  c.mem.checks[c.mem.pulls[0]!.headSha] = [];
  c.mem.required.main = ["test"];

  const started = Date.now();
  const r = c.checks({ wait: true, timeout: 0.5, missingAfter: 0.1 });

  assert.ok(Date.now() - started >= 400, "it waited up to the timeout");
  assert.doesNotMatch(r.hint!, /may never report/);
});

test("lth pr checks --rerun says so when the forge had no failed run to start again", (t) => {
  const c = inReview(t);
  const head = c.mem.pulls[0]!.headSha;

  c.mem.checks[head] = [{ name: "test", state: "failure" }];
  c.mem.hub.rerunFailed = () => 0;

  const r = c.checks({ rerun: true });

  assert.equal(r.code, 3);
  assert.match(r.error!, /no failed run/);
  assert.doesNotMatch(c.events(), /ci-rerun/);
});

test("lth pr checks --wait names a required check still missing a while after the others settled, without waiting on", (t) => {
  const c = inReview(t);

  process.env.LTH_POLL_MS = "50";
  c.mem.checks[c.mem.pulls[0]!.headSha] = [{ name: "test", state: "success" }];
  c.mem.required.main = ["test", "e2e"];

  const started = Date.now();
  const r = c.checks({ wait: true, timeout: 30, missingAfter: 0.2 });

  assert.equal(r.code, 3);
  assert.equal(r.data.state, "missing");
  assert.deepEqual(r.data.missing, ["e2e"]);
  assert.match(r.hint!, /e2e/);
  assert.match(r.hint!, /may never report/);
  assert.ok(Date.now() - started < 5000, "it stopped well before the timeout");
});

test("CI is typed: a failure, a pending check, a required check not reported, none, and green", () => {
  const ok = { name: "test", state: "success" as const };

  assert.deepEqual(ciState([ok, { name: "lint", state: "failure" }], ["test"]).state, "failing");
  assert.deepEqual(ciState([ok, { name: "lint", state: "pending" }], []).state, "pending");
  assert.deepEqual(ciState([ok], ["test", "e2e"]), { state: "missing", missing: ["e2e"] });
  assert.deepEqual(ciState([], []).state, "none");
  assert.deepEqual(ciState([ok, { name: "docs", state: "skipped" }], ["test"]).state, "green");
});

test("lth work close refuses before the merge, then closes the issue, clears its status and marks the task done, once", (t) => {
  const c = inReview(t);

  assert.equal(c.close().code, 3);
  assert.deepEqual(c.mem.closed, []);

  c.merge();

  const first = c.close();

  assert.equal(first.code, 0, JSON.stringify(first));
  assert.equal(first.data.issue, "closed");
  assert.equal(first.data.task, "done");
  assert.equal(c.mem.store.get("6")!.state, "closed");
  assert.deepEqual(c.mem.statuses.at(-1), { id: "6", status: "" });
  assert.equal(c.state().state, "done");

  const again = c.close();

  assert.equal(again.data.issue, "already");
  assert.equal(again.data.task, "already done");
});

test("a closing summary goes through the preview and is posted once", (t) => {
  const c = inReview(t);
  const file = join(c.home, "summary.md");

  c.merge();
  writeFileSync(file, "Done in the pull request.\n");

  const preview = c.close({ file });

  assert.equal(preview.code, 3);
  assert.match(preview.hint ?? "", /lth work close '6' --summary-file .* --approve/);
  assert.equal(c.mem.store.get("6")!.state, "open");
  assert.deepEqual(c.mem.posted, []);

  const hash = preview.data.hash;

  assert.equal(c.close({ file, approve: hash }).data.summary, "posted");
  assert.equal(c.close({ file, approve: hash }).data.summary, "already");
  assert.deepEqual(c.mem.posted, [{ id: "6", body: "Done in the pull request.\n" }]);
});

test("a task whose pull request was opened and merged outside lth still closes to done", (t) => {
  const c = cycle(t);

  c.built();
  c.push();
  c.mem.pulls.push({
    number: "77",
    url: "u",
    state: "merged",
    head: BRANCH,
    base: "main",
    headSha: SHA,
    title: "t",
    body: "b",
    draft: false,
    assignee: "",
  });

  const r = c.close();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.task, "done");
});

test("a read-only tracker is never asked to close the issue or clear its status; the task still closes and the user is told", (t) => {
  const c = inReview(t);
  const readOnly = {
    ...c.mem.hub,
    readOnly: true,
    closeIssue: () => assert.fail("a read-only tracker was asked to close the issue"),
    setStatus: () => assert.fail("a read-only tracker was asked to change a status"),
  };

  c.merge();

  const r = c.close({}, readOnly);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.match(r.data.issue, /read-only, close it by hand/);
  assert.equal(r.data.status, "not cleared: read-only tracker", "its status is never touched either");
  assert.equal(r.data.task, "done");
});

test("the shape check names each missing part: a reference to another issue does not count, and the title is at most 100 characters", () => {
  assert.deepEqual(shapeProblems("feat(x): y", prBody(), "Closes #6"), []);
  assert.equal(shapeProblems("feat(x): y", prBody(), "Closes #7").length, 1);
  assert.equal(shapeProblems("feat: x", prBody("12"), "Closes #1").length, 1);
  assert.equal(shapeProblems("feat: " + "x".repeat(120), prBody(), "Closes #6").length, 1);
  assert.equal(shapeProblems("feat(forge): " + "a".repeat(100), prBody(), "Closes #6").length, 1);
  assert.deepEqual(shapeProblems("feat(forge): " + "a".repeat(80), prBody(), "Closes #6"), []);
});

test("with the repo's own title pattern the title need not be Conventional Commits, but still fits in 100 characters", () => {
  assert.deepEqual(shapeProblems("[CC] Paste images - PD-7", prBody(), "Closes #6", undefined, false), []);
  assert.equal(shapeProblems(`[CC] ${"a".repeat(100)} - PD-7`, prBody(), "Closes #6", undefined, false).length, 1);
});

const QUEUED = "\n- [queue] Name the flag --all or --every? — Proposal: --all, as git does\n";

test("the pull request's preview names the task's queued decisions, and its OK marks them answered", (t) => {
  const c = cycle(t);

  c.ready();
  appendFileSync(join(c.dir(), "work.md"), QUEUED);

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.deepEqual(
    preview.data.queued.map((q: { doubt: string; proposal: string }) => [q.doubt, q.proposal]),
    [["Name the flag --all or --every?", "--all, as git does"]],
  );
  assert.match(preview.error!, /queued decisions/);

  // The hash covers them: one queued after the preview needs a new one.
  appendFileSync(join(c.dir(), "work.md"), "- [queue] Sort by date? — Proposal: yes\n");
  assert.equal(c.pr({ approve: preview.data.hash }).code, 3, "a decision queued after the preview opens nothing");
  assert.deepEqual(c.mem.pulls, []);

  const again = c.pr();

  assert.equal(again.data.queued.length, 2);
  assert.equal(c.pr({ approve: again.data.hash }).code, 0);

  const work = readFileSync(join(c.dir(), "work.md"), "utf8");

  assert.doesNotMatch(work, /\[queue\]/);
  assert.match(work, /- \[answered\] Name the flag --all or --every\? — Proposal: --all, as git does — Answer: /);
  assert.match(c.events(), /"queued":\["[0-9a-f]+","[0-9a-f]+"\]/);
});

test("a task with a queued decision unanswered cannot be closed, and the refusal names it", (t) => {
  const c = inReview(t);

  c.merge();
  appendFileSync(join(c.dir(), "work.md"), QUEUED);

  const refused = c.close();

  assert.equal(refused.code, 3, JSON.stringify(refused));
  assert.equal(refused.data.queued[0].doubt, "Name the flag --all or --every?", "the task's text, as data");
  assert.doesNotMatch(refused.error!, /Name the flag/, "never in lathe's own words");
  assert.match(refused.error!, new RegExp(refused.data.queued[0].id));
  assert.deepEqual(c.mem.closed, [], "nothing closed");
  assert.equal(c.state().state, "in_review");

  const moved = c.move("6", "done");

  assert.equal(moved.code, 3, "nor moved to done by hand");
  assert.equal(moved.data.queued[0].doubt, "Name the flag --all or --every?");
  assert.equal(c.state().state, "in_review");

  // Only lathe marks it answered: the session's own [answered] still leaves it open.
  writeFileSync(join(c.dir(), "work.md"), readFileSync(join(c.dir(), "work.md"), "utf8").replace("[queue]", "[answered]"));
  assert.equal(c.close().code, 3, "the work file's text is not the user's answer");

  // The user's acceptance, recorded by lathe alone, is.
  const id = refused.data.queued[0].id;

  assert.match(refused.hint!, /lth decisions --accept 6 <id>/, "the refusal says how to accept");
  assert.equal(call(() => acceptDecisions(c.repo, "6", [id])).code, 0);
  assert.equal(c.close().code, 0);
});

test("a queued line changed to [answered] by the session is still named in the pull request's preview", (t) => {
  const c = cycle(t);

  c.ready();
  appendFileSync(join(c.dir(), "work.md"), QUEUED);
  c.move("6", "built");
  writeFileSync(join(c.dir(), "work.md"), readFileSync(join(c.dir(), "work.md"), "utf8").replace("[queue]", "[answered]"));

  const preview = c.pr();

  assert.equal(preview.code, 3);
  assert.equal(preview.data.queued[0].doubt, "Name the flag --all or --every?");
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
  assert.match(c.events(), /"event":"queued-answered","ids":\["[0-9a-f]+"\],"by":"preview"/);
});

test("a decision queued after the pull request opened is shown before it goes back to review, and its OK answers it", (t) => {
  const c = ciFix(t);

  appendFileSync(join(c.dir(), "work.md"), QUEUED);
  c.judge();
  c.review("code");
  c.review("security");

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.equal(preview.data.queued[0].proposal, "--all, as git does");
  assert.notEqual(c.state().state, "in_review");
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
  assert.equal(c.state().state, "in_review");
  assert.match(readFileSync(join(c.dir(), "work.md"), "utf8"), /\[answered\] Name the flag/);
});

test("a different answer to a queued decision once the branch is pushed takes the task from delivering back to building", (t) => {
  const c = cycle(t);

  c.ready();
  appendFileSync(join(c.dir(), "work.md"), QUEUED);
  assert.equal(c.state().state, "delivering");

  const [q] = c.pr().data.queued;
  const file = join(c.home, "answer.md");

  writeFileSync(file, "Call it --every.\n");

  const sent = call(() => sendTo(() => c.mem.hub, claude, c.repo, "6", { file, ci: false, queued: [q.id] }));

  assert.equal(sent.code, 0, JSON.stringify(sent));
  assert.equal(c.state().state, "building");
  assert.equal(c.move("6", "built").code, 0, "and on to built once changed");
});

test("the pull request's preview lists the queued decisions answered outside it too, each with how and when", (t) => {
  const c = cycle(t);

  c.ready();
  appendFileSync(join(c.dir(), "work.md"), QUEUED);

  const [q] = c.pr().data.queued;

  assert.equal(call(() => acceptDecisions(c.repo, "6", [q.id])).code, 0);

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.equal(preview.data.queued, undefined, "none open");
  assert.deepEqual(
    preview.data.answered.map((a: { id: string; doubt: string; by: string }) => [a.id, a.doubt, a.by]),
    [[q.id, "Name the flag --all or --every?", "accept"]],
  );
  assert.match(preview.data.answered[0].at, /^\d{4}-\d\d-\d\dT/);
  assert.match(preview.error!, /already answered/);
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
});

test("a queued decision answered outside the preview after the pull request opened is shown before it goes back to review", (t) => {
  const c = ciFix(t);

  appendFileSync(join(c.dir(), "work.md"), QUEUED);

  const [q] = openQueued(c.dir());

  assert.equal(call(() => acceptDecisions(c.repo, "6", [q!.id])).code, 0);
  c.judge();
  c.review("code");
  c.review("security");

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.equal(preview.data.answered[0].by, "accept");
  assert.notEqual(c.state().state, "in_review");
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
  assert.equal(c.state().state, "in_review");

  // Shown once: after another fix, it is not asked again.
  c.move("6", "building");
  c.commit("c.txt", "c\n", "fix(forge): another check");
  c.move("6", "built");
  c.push();
  c.judge();
  c.review("code");
  c.review("security");
  assert.equal(c.pr().code, 0);
});

test("once the pull request is merged, a different answer to a queued decision is refused and a follow-up issue proposed", (t) => {
  const c = inReview(t);

  c.merge();
  appendFileSync(join(c.dir(), "work.md"), QUEUED);

  const refused = c.close();

  assert.equal(refused.code, 3);
  assert.match(refused.hint!, /merged.*lth issue create.*lth decisions --accept 6 <id>/s, "close proposes the follow-up too");

  const [q] = openQueued(c.dir());
  const file = join(c.home, "answer.md");

  writeFileSync(file, "Keep the old output.\n");

  const sent = call(() => sendTo(() => c.mem.hub, claude, c.repo, "6", { file, ci: false, queued: [q!.id] }));

  assert.equal(sent.code, 3, JSON.stringify(sent));
  assert.match(sent.error!, /merged/);
  assert.match(sent.hint!, /lth issue create.*lth decisions --accept 6 /s);
  assert.equal(openQueued(c.dir()).length, 1, "nothing recorded");
  assert.equal(c.state().state, "in_review", "what was merged stays as it is");
});
