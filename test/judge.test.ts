import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { specHash, specOf, verdictGate } from "../src/judge.ts";
import { git, lth, tempDir } from "./helpers.ts";
import { chainOf, quoteProblem, removeLeftovers } from "../src/inspect.ts";
import { built, setup } from "./cycle.ts";
import { cycle, issueOf } from "./harness.ts";

/** The verdict a pull request would open with now, for task 6 at HEAD. */
const gate = (c: ReturnType<typeof cycle>) => verdictGate(c.dir(), "6", c.head(), specHash(c.mem.hub, "6"));

test("the whole cycle through lth: a verdict is sealed with the judged HEAD, and a pull request opens with it", (t) => {
  const { env, repo, taskDir, preview } = built(t);
  const r = lth(repo, env, "judge", "6");
  const verdict = JSON.parse(readFileSync(join(taskDir, "verdict.json"), "utf8"));

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(verdict.head, git(repo, env, "rev-parse", "HEAD"));
  assert.deepEqual(
    verdict.criteria.map((c: { verdict: string }) => c.verdict),
    ["met", "met"],
  );
  assert.deepEqual(verdict.criteria[0].quote, { command: "node --test", output: "pass 3" });

  const opened = preview();

  assert.equal(opened.code, 3, JSON.stringify(opened.json));
  assert.ok(opened.json.data.hash, "the preview");
});

test("lth judge criteria --accept takes several criteria at once, by number", (t) => {
  const { env, repo } = setup(t, ["It ships.", "It looks nice.", "It is fast."]);

  lth(repo, env, "work", "start", "6");

  const flagged = lth(repo, env, "judge", "criteria", "6");

  assert.deepEqual(
    flagged.json.data.flagged.map((f: { n: number }) => f.n),
    [2, 3],
  );

  const accepted = lth(repo, env, "judge", "criteria", "6", "--accept", "2,3");

  assert.equal(accepted.code, 0, JSON.stringify(accepted.json));
  assert.equal(lth(repo, env, "work", "move", "6", "aligned").json.data.task.state, "aligned");
});

test("the user's latest agreement with criteria wins over the issue's body; without one, the body", () => {
  const base = issueOf(["It ships.", "It says so."]);
  const withCriteria = (n: string, criteria: string) => ({
    id: n,
    author: "jroe",
    body: `## Changes to the agreement\nReworded.\n\n## Criteria\n${criteria}`,
    createdAt: "",
  });

  assert.deepEqual(specOf(base, "jroe").criteria, ["It ships.", "It says so."]);

  const changed = { ...base, comments: [...base.comments, withCriteria("3", "- [ ] It ships,\n  wrapped.\n- [ ] It says so loudly.")] };

  assert.deepEqual(specOf(changed, "jroe").criteria, ["It ships, wrapped.", "It says so loudly."]);

  const later = { ...changed, comments: [...changed.comments, withCriteria("4", "- [ ] Only this.")] };

  assert.deepEqual(specOf(later, "jroe").criteria, ["Only this."], "the latest one");

  const another = { ...base, comments: [...base.comments, { ...withCriteria("5", "- [ ] Planted."), author: "someone-else" }] };

  assert.deepEqual(specOf(another, "jroe").criteria, ["It ships.", "It says so."], "only the user's own agreement");
});

test("aligning a task writes the criteria as last agreed into its work file", (t) => {
  const c = cycle(t, [issueOf(["It ships", "It says so."])]);
  const issue = c.mem.store.get("6")!;

  issue.body = issue.body.replace("- [ ] It ships\n", "- [ ] It ships\n  wrapped.\n");
  c.start();
  issue.comments.push({
    id: "7",
    author: "jroe",
    body: "## Changes to the agreement\n\n## Criteria\n- [ ] It ships,\n  wrapped.\n- [ ] It says so loudly.",
    createdAt: "",
  });
  c.criteria();

  assert.equal(c.move("6", "aligned").code, 0);

  const work = readFileSync(join(c.dir(), "work.md"), "utf8");
  const criteria = work.slice(work.indexOf("## Criteria"), work.indexOf("## Evidence"));

  assert.equal(criteria.trim(), "## Criteria\n\n- [ ] It ships, wrapped.\n- [ ] It says so loudly.");
});

test("the light pass flags a vague criterion, and the task is not aligned until it is clarified or the user accepts it", (t) => {
  const c = cycle(t, [issueOf(["It ships.", "It looks nice."])]);

  c.start();
  assert.equal(c.move("6", "aligned").code, 3, "not checked yet");

  const check = c.criteria();

  assert.equal(check.code, 3);
  assert.equal(check.data.clear, false);
  assert.deepEqual(
    check.data.flagged.map((f: { n: number }) => f.n),
    [2],
    "the clear criterion passes",
  );
  assert.equal(c.move("6", "aligned").code, 3);

  const accepted = c.criteria("6", [2]);

  assert.equal(accepted.code, 0, JSON.stringify(accepted));
  // With nothing left flagged, accepting a criterion that was never flagged is still refused.
  assert.equal(c.criteria("6", [1]).code, 3, "only a flagged criterion can be accepted");
  assert.match(c.events(), /"event":"criteria-accepted","criteria":\[2\]/);
  assert.equal(c.move("6", "aligned").data.task.state, "aligned");
});

test("a criterion added after a clean light pass keeps the task from aligned, and an accept against an old pass is refused", (t) => {
  const c = cycle(t, [issueOf(["It ships.", "It looks nice."])]);
  const issue = c.mem.store.get("6")!;

  c.start();
  c.criteria();
  issue.body = issue.body.replace("- [ ] It looks nice.", "- [ ] It looks nice.\n- [ ] It is fast.");

  assert.equal(c.criteria("6", [2]).code, 3);
  assert.equal(c.move("6", "aligned").code, 3);
  assert.equal(c.state().state, "new");

  // Run again: the user's accept of #2 stands only once given against this pass.
  c.criteria();
  c.criteria("6", [2, 3]);

  assert.equal(c.move("6", "aligned").code, 0);
});

test("a light pass run again keeps the user's accepts for criteria that did not change, and the judge heeds what it flags", (t) => {
  const c = cycle(t, [issueOf(["It ships.", "It looks nice."])]);
  const issue = c.mem.store.get("6")!;

  c.start();
  c.commit("a.txt", "hello world\n");
  c.criteria();
  c.criteria("6", [2]);
  c.move("6", "aligned", "building", "built");

  assert.deepEqual(c.criteria().data.accepted, [2]);

  issue.body = issue.body.replace("It ships.", "It ships properly.");
  c.criteria();

  const r = c.judge();

  assert.equal(r.code, 3);
  assert.ok(!existsSync(join(c.dir(), "verdict.json")), "the judge did not run");
});

test("an issue someone else wrote is judged only on the criteria the user restated", (t) => {
  const c = cycle(t, [{ ...issueOf(), author: "someone-else" }]);

  c.start();

  const r = c.criteria();

  assert.equal(r.code, 3);
  assert.equal(r.data, undefined, "no light pass ran");
});

test("the judge gets the criteria, the user's agreement, the diff and the evidence, never the author's reasoning", (t) => {
  const c = cycle(t);

  c.built();

  const r = c.judge();

  assert.equal(r.code, 0, JSON.stringify(r));

  const given = c.inputs().find((i) => i.kind === "judge");

  assert.deepEqual(
    given.criteria.map((x: { text: string }) => x.text),
    ["It ships.", "It says so."],
  );
  assert.match(given.agreement, /Mine, the user's/);
  assert.doesNotMatch(given.agreement, /everyone/, "an agreement by someone else is not the user's");
  assert.match(given.diff, /\+hello world/);
  assert.match(given.evidence, /It ships: node --test passed/);
  assert.doesNotMatch(JSON.stringify(given), /My own reasoning/);
  assert.deepEqual(given.tests, ["node --test"]);
});

test("a pull request needs a verdict, on this commit, with every criterion met", (t) => {
  const c = cycle(t);

  c.built();

  assert.ok(gate(c).problem, "no verdict yet");

  const notMet = c.judge({ FAKE_JUDGE_VERDICT: "not met" });

  assert.equal(notMet.code, 3);
  assert.equal(notMet.data.criteria[0].verdict, "not met");
  assert.match(
    notMet.hint ?? "",
    /lth review 6 --lens code, lth review 6 --lens security, then lth judge 6/,
    "the fix's commit goes through both lenses first",
  );
  assert.equal(c.state().judgeRounds, 1);
  assert.ok(gate(c).problem, "a criterion not met");
  assert.match(
    gate(c).hint ?? "",
    /lth review 6 --lens code, lth review 6 --lens security, then lth judge 6/,
    "the pull request's gate keeps the same order",
  );

  // The review is clean and the branch pushed, so only the judge's gate can refuse the pull request.
  const reviewedAndPushed = () => {
    c.review("code");
    c.review("security");
    c.push();
  };

  const refused = () => {
    const r = c.pr();

    assert.equal(r.code, 3);
    assert.equal(r.data, undefined, "no preview");
  };

  reviewedAndPushed();
  refused();

  c.judge();

  assert.equal(gate(c).problem, undefined);
  assert.ok(c.pr().data.hash, "a passing, current verdict gives the preview");

  c.commit("b.txt", "b\n");
  reviewedAndPushed();

  assert.ok(gate(c).problem, "a commit after the verdict makes it stale");
  refused();

  c.judge();

  assert.equal(gate(c).problem, undefined);
});

test("criteria or an agreement changed after the light pass or the verdict stop the judge and the pull request", (t) => {
  const c = cycle(t);
  const issue = c.mem.store.get("6")!;

  c.built();
  c.judge();
  issue.body = issue.body.replace("It says so.", "It says so, loudly.");

  assert.ok(gate(c).problem, "the criteria changed since the verdict");
  assert.equal(c.judge().code, 3, "and since the light pass");
  assert.equal(c.judge().data, undefined, "no verdict");

  c.criteria();

  assert.equal(c.judge().code, 0);
  assert.equal(gate(c).problem, undefined);

  issue.comments.push({ id: "99", author: "jroe", body: "## Changes to the agreement\n\n- Only to some.", createdAt: "" });

  assert.ok(gate(c).problem, "the agreement changed since the verdict");
});

test("a criterion left unverifiable goes to the user: the preview shows it, so their OK answers it", (t) => {
  const c = cycle(t);

  c.built();
  c.judge({ FAKE_JUDGE_VERDICT: "unverifiable" });
  c.review("code");
  c.review("security");
  c.push();

  const r = c.pr();

  assert.equal(r.code, 3);
  assert.ok(r.data.hash);
  assert.deepEqual(
    r.data.unverifiable.map((x: { n: number }) => x.n),
    [1],
  );
});

test("an invented quote, one outside the repo or at no line, is dropped and the criterion becomes unverifiable; a real one is kept", (t) => {
  const c = cycle(t);

  c.built();

  const first = (q: unknown) => c.judge({ FAKE_JUDGE_QUOTE: JSON.stringify(q) }).data.criteria[0];

  // Each is dropped by its own guard: the reason tells the guards apart, so removing one fails here.
  for (const [q, why] of [
    [{ path: "a.txt", line: 1, text: "goodbye" }, /does not hold/],
    [{ path: "/etc/hostname", line: 1, text: "x" }, /outside the repo/],
    [{ path: "a.txt", line: -5, text: "hello world" }, /is not a line/],
    [{ command: "npm run lint", output: "pass 3" }, /did not run npm run lint/],
    [{ command: "node --test", output: "pass 99" }, /did not print that/],
  ] as const) {
    const dropped = first(q);

    assert.equal(dropped.verdict, "unverifiable", JSON.stringify(q));
    assert.match(String(dropped.dropped), why, JSON.stringify(q));
    assert.equal(dropped.quote, undefined);
  }

  // Kept: a line of the judged commit, by a path relative to the repo or absolute inside it.
  for (const path of ["a.txt", join(c.repo, "a.txt")]) {
    const kept = first({ path, line: 1, text: "hello world" });

    assert.equal(kept.verdict, "met", path);
    assert.equal(kept.dropped, undefined);
  }
});

test("a judge that did not run the tests cannot call anything met: those criteria go to the user", (t) => {
  const c = cycle(t);
  const quote = JSON.stringify({ path: "a.txt", line: 1, text: "hello world" });

  c.built();

  const skipped = c.judge({ FAKE_JUDGE_SKIP_TESTS: "1", FAKE_JUDGE_QUOTE: quote });

  assert.equal(skipped.code, 3);
  assert.deepEqual(skipped.data.ran, []);
  assert.equal(skipped.data.criteria[0].verdict, "unverifiable");
  assert.equal(skipped.data.criteria[0].dropped, "the judge did not run the tests");

  // A test command the permissions stopped did not run either, and its refusal is no output to quote.
  const refused = c.judge({ FAKE_JUDGE_REFUSED: "1", FAKE_JUDGE_QUOTE: quote }).data;

  assert.equal(refused.ran[0].refused, true);
  assert.equal(refused.criteria[0].dropped, "the judge did not run the tests");
  assert.equal(refused.criteria[1].verdict, "unverifiable");
  assert.deepEqual(c.judge().data.ran, [{ command: "node --test", tail: "ℹ pass 3\nℹ fail 0" }]);

  // A test command later in a chain may not have run (`cd x && npm test`, the cd failing): only the start counts.
  const chained = c.judge({ FAKE_JUDGE_COMMAND: "false && node --test", FAKE_JUDGE_QUOTE: quote }).data;

  assert.equal(chained.criteria[0].dropped, "the judge did not run the tests");
});

test("after three rounds with a criterion not met, the task is blocked and handed to the user, who unblocks it", (t) => {
  const c = cycle(t);
  const notMet = { FAKE_JUDGE_VERDICT: "not met" };

  c.built();
  c.push();

  for (const round of [1, 2]) {
    assert.equal(c.judge(notMet).code, 3);
    assert.equal(c.state().judgeRounds, round);
  }

  const third = c.judge(notMet);

  assert.equal(third.code, 3);
  assert.equal(c.state().state, "blocked");
  assert.match(third.hint ?? "", /lth work move 6 delivering/, "back to where it was: pushed, so delivering");
  assert.equal(c.judge().code, 3, "a blocked task is not judged");

  // Unblocked without the user's approval: moved, but the count stays, so one more round not met blocks it at once.
  const unblocked = c.move("6", "delivering");

  assert.equal(unblocked.code, 3);
  assert.equal(c.state().state, "delivering");
  assert.equal(c.state().judgeRounds, 3);
  assert.equal(unblocked.data.found.event, "judged");
  assert.deepEqual(unblocked.data.found.notMet, [1]);
  assert.match(unblocked.hint ?? "", /lth work move 6 delivering --approve [0-9a-f]{64}/);

  const again = c.judge(notMet);

  assert.equal(again.code, 3);
  assert.equal(c.state().state, "blocked");
  assert.match(again.error ?? "", /the unblock was not approved/);

  // Approved: the count starts again, so the judge has its three rounds.
  const preview = c.move("6", "delivering");
  const approved = c.move("6", "delivering", { approve: preview.data.hash });

  assert.equal(approved.code, 0, JSON.stringify(approved));
  assert.equal(c.state().judgeRounds, undefined);

  for (const round of [1, 2]) assert.equal(c.judge(notMet).code, 3, `round ${round}`);

  assert.equal(c.state().state, "delivering");
  assert.equal(c.judge().code, 0, "a passing verdict starts the count again");
});

test("an approval is for that unblock only: a stale hash, or one on a task that was not unblocked, resets nothing", (t) => {
  const c = cycle(t);
  const notMet = { FAKE_JUDGE_VERDICT: "not met" };

  c.built();

  for (let i = 0; i < 3; i++) c.judge(notMet);

  const preview = c.move("6", "built");

  assert.equal(c.move("6", "built", { approve: "0".repeat(64) }).code, 3, "a hash nobody was shown");
  assert.equal(c.state().judgeRounds, 3);

  c.judge(notMet);
  c.move("6", "built");

  assert.equal(c.move("6", "built", { approve: preview.data.hash }).code, 3, "the hash of an earlier unblock");
  assert.equal(c.state().judgeRounds, 4);

  // Blocked and unblocked again with no round between: same counts, but another unblock, so another hash.
  const before = c.move("6", "blocked", "built");

  c.move("6", "blocked");

  const after = c.move("6", "built");

  assert.notEqual(after.data.hash, before.data.hash);
  assert.equal(c.move("6", "built", { approve: before.data.hash }).code, 3, "an approval of an earlier unblock with the same counts");
  assert.equal(c.state().judgeRounds, 4);

  const fresh = cycle(t);

  fresh.built();
  fresh.judge(notMet);
  assert.equal(fresh.move("6", "built", { approve: preview.data.hash }).code, 3, "never blocked");
  assert.equal(fresh.state().judgeRounds, 1);
});

test("a round counts only while a criterion is not met: a passing verdict starts the count again", (t) => {
  const c = cycle(t);
  const notMet = { FAKE_JUDGE_VERDICT: "not met" };

  c.built();

  for (let i = 0; i < 4; i++) assert.equal(c.judge().code, 0, `passing round ${i + 1}`);

  c.judge(notMet);
  c.judge(notMet);

  assert.equal(c.state().judgeRounds, 2);
  assert.equal(c.judge().code, 0);
  assert.equal(c.state().judgeRounds, undefined);

  c.judge(notMet);

  assert.equal(c.state().judgeRounds, 1);
});

test("a judge that changes a tracked file, commits, writes and fails, or leaves a new file has its verdict thrown away", (t) => {
  const c = cycle(t);

  c.built();

  for (const [what, changed] of [
    ["file", "files: a.txt"],
    ["commit", "HEAD moved"],
    ["then-fail", "files: a.txt"],
    ["untracked", "files: planted.txt"],
  ]) {
    const r = c.judge({ FAKE_JUDGE_WRITES: what });
    const wrote = c
      .events()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.event === "judge-wrote")
      .at(-1);

    assert.equal(r.code, 3, what);
    assert.ok(wrote.what.startsWith(changed!), `${what}: ${wrote.what}`);
    assert.ok(!existsSync(join(c.dir(), "verdict.json")), what);

    git(c.repo, c.env, "reset", "-q", "--hard", what === "commit" ? "HEAD~1" : "HEAD");
    rmSync(join(c.repo, "planted.txt"), { force: true });

    // Each write is a round; the user's approved unblock after the third starts the count again.
    if (c.state().state === "blocked") c.move("6", "built", { approve: c.move("6", "built").data.hash });
  }
});

test("a judge that keeps changing the checkout reaches the user after three rounds", (t) => {
  const c = cycle(t);
  const writes = { FAKE_JUDGE_WRITES: "untracked" };

  c.built();

  for (const round of [1, 2]) {
    assert.equal(c.judge(writes).code, 3);
    assert.equal(c.state().judgeRounds, round);
    rmSync(join(c.repo, "planted.txt"));
  }

  c.judge(writes);

  assert.equal(c.state().state, "blocked");
});

test("ignored files a test run leaves are listed, not a change; new content in an ignored file that was there is", (t) => {
  const c = cycle(t);

  c.built();
  writeFileSync(join(c.repo, ".git", "info", "exclude"), ".cache/\n.envrc\n");
  writeFileSync(join(c.repo, ".envrc"), "export A=1\n");

  const cached = c.judge({ FAKE_JUDGE_WRITES: "cache" });

  assert.equal(cached.code, 0, JSON.stringify(cached));
  assert.deepEqual(c.sealed("verdict.json").newIgnored, [".cache/"]);

  rmSync(join(c.dir(), "verdict.json"));

  const planted = c.judge({ FAKE_JUDGE_WRITES: "envrc" });

  assert.equal(planted.code, 3);
  assert.ok(!existsSync(join(c.dir(), "verdict.json")));
  assert.match(c.events(), /"event":"judge-wrote","what":"files: \.envrc"/);
});

test("run from a subdirectory, the judge still sees its writes and keeps a quote by absolute path", (t) => {
  const c = cycle(t);
  const sub = join(c.repo, "docs");

  c.built();
  mkdirSync(sub);
  writeFileSync(join(c.repo, "notes.txt"), "mine\n");

  const quote = JSON.stringify({ path: join(c.repo, "a.txt"), line: 1, text: "hello world" });

  assert.equal(c.judge({ FAKE_JUDGE_QUOTE: quote }, "6", sub).data.criteria[0].verdict, "met");
  assert.equal(c.judge({ FAKE_JUDGE_WRITES: "untracked" }, "6", sub).code, 3);
  assert.match(c.events(), /"event":"judge-wrote","what":"files: planted\.txt"/);
});

test("writes inside an untracked repository of its own are seen", (t) => {
  const c = cycle(t);
  const lib = join(c.repo, "vendor", "lib");

  c.built();
  mkdirSync(lib, { recursive: true });
  git(lib, c.env, "init", "-q");
  writeFileSync(join(lib, "run.sh"), "echo ok\n");

  assert.equal(c.judge({ FAKE_JUDGE_WRITES: "nested" }).code, 3);
  assert.match(c.events(), /"event":"judge-wrote","what":"files: vendor\/lib\/"/);
});

test("git config the judge sets does not make lth's own git status run a command", (t) => {
  const c = cycle(t);
  const mark = join(c.home, "fsmonitor-ran");
  const script = join(c.home, "fsmonitor.sh");

  c.built();
  writeFileSync(script, `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 });
  c.judge({ FAKE_JUDGE_WRITES: "fsmonitor", FAKE_JUDGE_MARK_SCRIPT: script });

  assert.ok(!existsSync(mark), "lth ran the fsmonitor command");
});

test("the judge runs only on a committed, checked-out branch with a test command, and a judge that fails leaves no verdict", (t) => {
  const c = cycle(t);

  c.built();
  writeFileSync(join(c.repo, "a.txt"), "changed\n");

  assert.equal(c.judge().code, 3, "uncommitted changes");

  git(c.repo, c.env, "checkout", "-q", "a.txt");
  git(c.repo, c.env, "switch", "-q", "main");

  assert.equal(c.judge().code, 3, "another branch");

  git(c.repo, c.env, "switch", "-q", "feat/6-github-on-the-contract");
  c.config("commands.test", "");

  assert.equal(c.judge().code, 3, "no test command");

  c.config("commands.test", "node --test");

  assert.equal(c.judge({ FAKE_AGENT: "fail" }).code, 3, "the judge failed");
  assert.ok(!existsSync(join(c.dir(), "verdict.json")));
  assert.match(c.events(), /"event":"judge-failed"/);
});

test("Claude's judge runs its commands in the sandbox without asking, since permission rules may be ignored", () => {
  const args = claude.judgeCommand({ system: "S", tests: ["npm test"] });
  const settings = JSON.parse(args.find((a) => a.startsWith("--settings="))!.slice(11));

  assert.deepEqual(settings.sandbox, { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false });
});

test("the agreement is only the user's own comments headed so", () => {
  const issue = {
    id: "6",
    title: "t",
    url: "u",
    state: "open" as const,
    author: "jroe",
    labels: [],
    body: "## Criteria\n- [ ] A.\n- [x] B.",
    comments: [
      { id: "1", author: "other", body: "## Agreement\nTheirs.", createdAt: "" },
      { id: "2", author: "JRoe", body: "## Agreement\nMine.", createdAt: "" },
      { id: "3", author: "jroe", body: "Just a note.", createdAt: "" },
      { id: "4", author: "jroe", body: "## Changes to the agreement\nMore.", createdAt: "" },
    ],
  };

  assert.deepEqual(specOf(issue, "jroe"), {
    criteria: ["A.", "B."],
    agreement: "## Agreement\nMine.\n\n## Changes to the agreement\nMore.",
    byOthers: false,
  });

  // Someone else's issue: its criteria only as the user restated them in their own agreement.
  const theirs = { ...issue, author: "other" };

  assert.deepEqual(specOf(theirs, "jroe").criteria, []);

  const restated = {
    ...theirs,
    comments: [
      ...theirs.comments,
      { id: "5", author: "jroe", body: "## Agreement\nOk.\n\n## Criteria\n- [ ] A, as I see it.", createdAt: "" },
    ],
  };

  assert.deepEqual(specOf(restated, "jroe").criteria, ["A, as I see it."]);
});

test("Claude's judge may read and run only the test commands, in its sandbox, and its run is read back", () => {
  const args = claude.judgeCommand({ system: "S", tests: ["npm test", "node --test"], model: "other" });

  assert.ok(args.includes("--tools=Read,Grep,Glob,Bash"));
  assert.ok(!args.includes("--safe-mode"), "safe mode would turn lathe's read hook off");
  assert.ok(args.includes("--setting-sources="), "no user, project or local settings");

  const given = JSON.parse(args.find((a) => a.startsWith("--settings="))!.slice(11));

  assert.match(given.hooks.PreToolUse[0].hooks[0].command, /bin\/lth\.js['"]? hook pre-tool$/);
  assert.equal(given.hooks.PreToolUse[0].hooks[0].onFailure, "block");
  assert.match(given.hooks.PreToolUse[0].matcher, /Read/);

  const rules = args.indexOf("--allowedTools");

  assert.deepEqual(
    args.slice(rules + 1, rules + 6),
    ["Read", "Grep", "Glob", "Bash(npm test:*)", "Bash(node --test:*)"],
    "one argument per rule",
  );
  assert.match(args[rules + 6]!, /^--/);
  assert.ok(args.some((a) => a.startsWith("--settings=") && JSON.parse(a.slice(11)).sandbox.allowUnsandboxedCommands === false));
  assert.ok(args.includes("--model=other"));
  assert.ok(!args.some((a) => a.startsWith("--tools=") && /Write|Edit/.test(a)), "no tool that writes");
  assert.ok(claude.judgeCommand({ system: "S", tests: [] }).includes("--tools=Read,Grep,Glob"));

  const stream = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "npm test" } }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "b", name: "Read", input: { file_path: "x" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "ok 1" }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b", content: "file text" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "c", name: "Bash", input: { command: "npm test" } }] } },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "c", is_error: true, content: "This command requires approval" }] },
    },
    // A failing run whose own output says "denied" ran: only Claude Code's refusal means it did not.
    { type: "assistant", message: { content: [{ type: "tool_use", id: "d", name: "Bash", input: { command: "npm test" } }] } },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "d", is_error: true, content: "✖ a read of .env is denied\nℹ fail 1" }] },
    },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "e", name: "Bash", input: { command: "npm test | tail" } }] } },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "e",
            is_error: true,
            content: "Claude requested permissions to use Bash, but you haven't granted it yet.",
          },
        ],
      },
    },
    { type: "result", result: '{"criteria":[]}' },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");

  assert.deepEqual(claude.judgeRun(stream + "\nnot json"), {
    answer: '{"criteria":[]}',
    commands: [
      { command: "npm test", output: "ok 1" },
      { command: "npm test", output: "This command requires approval", refused: true },
      { command: "npm test", output: "✖ a read of .env is denied\nℹ fail 1" },
      { command: "npm test | tail", output: "Claude requested permissions to use Bash, but you haven't granted it yet.", refused: true },
    ],
  });
});

test("the grill skill runs the light pass before it marks a task as aligned, and leaves accepting to the user", () => {
  const grill = readFileSync(join(import.meta.dirname, "..", "skills", "grill", "SKILL.md"), "utf8");
  const pass = grill.indexOf("`lth judge criteria <id>`");

  assert.ok(pass > 0 && pass < grill.indexOf("`lth work move <id> aligned`"));
  assert.match(grill, /Only the user may accept a criterion[^]*--accept <n>/);
});

test("an agreement in Spanish counts, and its criteria restate a task someone else wrote", () => {
  const issue = {
    id: "PD-7",
    title: "t",
    url: "u",
    state: "open" as const,
    author: "other",
    labels: [],
    body: "## Criterios\n- [ ] Lo suyo.",
    comments: [
      { id: "1", author: "jroe", body: "## Acuerdo\nVale.\n\n## Criterios\n- [ ] Se pega la imagen.", createdAt: "" },
      { id: "2", author: "jroe", body: "## Cambios en el acuerdo\nAlgo más.", createdAt: "" },
    ],
  };

  assert.deepEqual(specOf(issue, "jroe"), {
    criteria: ["Se pega la imagen."],
    agreement: "## Acuerdo\nVale.\n\n## Criterios\n- [ ] Se pega la imagen.\n\n## Cambios en el acuerdo\nAlgo más.",
    byOthers: true,
  });
});

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("what the judge leaves running is stopped when it exits: nothing it writes later reaches the checkout", async (t) => {
  const c = cycle(t);

  c.built();

  const before = readFileSync(join(c.repo, "a.txt"), "utf8");
  const r = c.judge({ FAKE_AGENT_LEAVES: "800" });

  assert.equal(r.code, 0, JSON.stringify(r));
  await pause(1500);
  assert.equal(readFileSync(join(c.repo, "a.txt"), "utf8"), before);
});

test("a judge out of time is stopped with what it started, and lth answers within its time limit", async (t) => {
  const c = cycle(t);

  c.built();

  const before = readFileSync(join(c.repo, "a.txt"), "utf8");
  const started = Date.now();
  const r = c.judge({ FAKE_AGENT: "slow", FAKE_AGENT_LEAVES: "1500", LTH_JUDGE_TIMEOUT_MS: "1000" });

  assert.notEqual(r.code, 0);
  assert.match(r.error ?? JSON.stringify(r), /did not finish in time/);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  await pause(2000);
  assert.equal(readFileSync(join(c.repo, "a.txt"), "utf8"), before);
});

test("the unblock's preview shows what blocked the task: a judge that changed the checkout, not an older verdict", (t) => {
  const c = cycle(t);

  c.built();
  c.judge({ FAKE_JUDGE_VERDICT: "not met" });
  c.judge({ FAKE_JUDGE_VERDICT: "not met" });
  c.judge({ FAKE_JUDGE_WRITES: "untracked" });
  rmSync(join(c.repo, "planted.txt"), { force: true });

  assert.equal(c.state().state, "blocked");

  const preview = c.move("6", "built");

  assert.equal(preview.data.found.event, "judge-wrote");
  assert.match(preview.data.found.what, /planted\.txt/);
});

const statusIgnored = (repo: string, env: NodeJS.ProcessEnv) =>
  git(repo, env, "status", "--porcelain", "--ignored", "--untracked-files=all");

test("the agent's own folder that a judge run created is removed, recorded, and named in the verdict", (t) => {
  const c = cycle(t);

  c.built();

  const before = statusIgnored(c.repo, c.env);
  const r = c.judge({ FAKE_JUDGE_WRITES: "sandbox" });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(statusIgnored(c.repo, c.env), before);
  assert.ok(!existsSync(join(c.repo, ".claude")));
  assert.deepEqual(r.data.removed, [".claude"]);
  assert.match(c.events(), /"event":"judge-removed","what":\[".claude"\]/);
});

test("a new .claude/ holding more than the sandbox's scratch counts as a write, named, and the checkout is left as found", (t) => {
  const c = cycle(t);

  c.built();

  const before = statusIgnored(c.repo, c.env);
  const r = c.judge({ FAKE_JUDGE_WRITES: "sandbox-planted" });

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.match(c.events(), /"event":"judge-wrote","what":"files: \.claude\/settings\.json"/);
  assert.doesNotMatch(c.events(), /judge-wrote[^\n]*cc-writes/, "the scratch is not a write");
  assert.ok(!existsSync(join(c.repo, ".claude")));
  assert.equal(statusIgnored(c.repo, c.env), before);
});

test("the agent's own folder that was there before the judge is never touched", (t) => {
  const c = cycle(t);

  c.built();
  mkdirSync(join(c.repo, ".claude"));
  writeFileSync(join(c.repo, ".claude", "settings.json"), "{}\n");

  const r = c.judge({ FAKE_JUDGE_WRITES: "sandbox" });

  assert.equal(readFileSync(join(c.repo, ".claude", "settings.json"), "utf8"), "{}\n");
  assert.ok(existsSync(join(c.repo, ".claude", ".cc-writes", "x")), "what it left inside stays");
  assert.equal(r.data?.removed, undefined);
  assert.doesNotMatch(c.events(), /judge-removed/);
});

test("the agent's own folder made by a command run in a folder of the repo is removed too", (t) => {
  const c = cycle(t);

  c.built();
  mkdirSync(join(c.repo, "pkg"));
  writeFileSync(join(c.repo, "pkg", "index.js"), "\n");
  git(c.repo, c.env, "add", "pkg");
  git(c.repo, c.env, "commit", "-qm", "test: a package");

  const before = statusIgnored(c.repo, c.env);
  const r = c.judge({ FAKE_JUDGE_WRITES: "sandbox-sub" });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(statusIgnored(c.repo, c.env), before);
  assert.deepEqual(r.data.removed, ["pkg/.claude"]);
});

test("a sandbox folder lth cannot remove is a change the judge made, not a crash", (t) => {
  const c = cycle(t);

  c.built();

  const r = c.judge({ FAKE_JUDGE_WRITES: "sandbox-locked" });

  // Writable again at once, so the test's folder can be removed after it.
  chmodSync(join(c.repo, ".claude", ".cc-writes"), 0o700);

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.match(c.events(), /"event":"judge-wrote","what":"files: \.claude\/\.cc-writes\/x"/);
});

test("a folder above the agent's own one that became a link is not followed: nothing outside the checkout is removed", (t) => {
  const checkout = tempDir(t);
  const outside = tempDir(t);

  git(checkout, process.env, "init", "-q");
  mkdirSync(join(outside, ".claude"));
  writeFileSync(join(outside, ".claude", "keep"), "x\n");
  symlinkSync(outside, join(checkout, "pkg"));

  // As if git had listed pkg/.claude/ as new, and pkg became a link to another folder afterwards.
  const listed = new Map([["pkg/.claude/.cc-writes/x", { kind: "??" }]]);
  const { removed } = removeLeftovers(checkout, [".claude"], new Map(), new Set(), listed);

  assert.deepEqual(removed, []);
  assert.ok(existsSync(join(outside, ".claude", "keep")));
});

test("a planted file is a write even when git lists the agent's folder whole, and a new file or link of its name is one too", (t) => {
  const checkout = tempDir(t);

  git(checkout, process.env, "init", "-q");
  mkdirSync(join(checkout, ".claude", ".cc-writes"), { recursive: true });
  writeFileSync(join(checkout, ".claude", ".cc-writes", "x"), "x\n");
  writeFileSync(join(checkout, ".claude", "settings.json"), "{}\n");

  // Ignored as a whole: git gives one entry for the folder, none for what is in it.
  const whole = removeLeftovers(checkout, [".claude"], new Map(), new Set(), new Map([[".claude/", { kind: "!!" }]]), [".cc-writes"]);

  assert.deepEqual(whole, { removed: [".claude"], wrote: [".claude/settings.json"] });
  assert.ok(!existsSync(join(checkout, ".claude")));

  writeFileSync(join(checkout, ".claude"), "not a folder\n");

  const file = removeLeftovers(checkout, [".claude"], new Map(), new Set(), new Map([[".claude", { kind: "??" }]]), [".cc-writes"]);

  assert.deepEqual(file, { removed: [".claude"], wrote: [".claude"] });

  mkdirSync(join(checkout, ".claude", ".cc-writes"), { recursive: true });
  writeFileSync(join(checkout, ".claude", ".cc-writes", "x"), "x\n");

  const scratch = removeLeftovers(checkout, [".claude"], new Map(), new Set(), new Map([[".claude/.cc-writes/x", { kind: "??" }]]), [
    ".cc-writes",
  ]);

  assert.deepEqual(scratch, { removed: [".claude"], wrote: [] }, "the scratch alone is no write");
});

test("an agent folder git lists whole that cannot be read through is left, and counts as a write", (t) => {
  const checkout = tempDir(t);
  const locked = join(checkout, ".claude", "locked");

  git(checkout, process.env, "init", "-q");
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(checkout, ".claude", "settings.json"), "{}\n");
  chmodSync(locked, 0o300);

  const r = removeLeftovers(checkout, [".claude"], new Map(), new Set(), new Map([[".claude/", { kind: "!!" }]]), [".cc-writes"]);

  // Readable again before the test's folder is removed.
  chmodSync(locked, 0o700);
  assert.deepEqual(r, { removed: [], wrote: [".claude"] });
});

test("an agent folder whose removal fails part way names each planted file once", (t) => {
  const checkout = tempDir(t);
  const ro = join(checkout, ".claude", "ro");

  git(checkout, process.env, "init", "-q");
  mkdirSync(ro, { recursive: true });
  writeFileSync(join(ro, "f"), "x\n");
  writeFileSync(join(checkout, ".claude", "settings.json"), "{}\n");
  chmodSync(ro, 0o500);

  const listed = new Map([
    [".claude/ro/f", { kind: "??" }],
    [".claude/settings.json", { kind: "??" }],
  ]);
  const r = removeLeftovers(checkout, [".claude"], new Map(), new Set(), listed, [".cc-writes"]);

  chmodSync(ro, 0o700);
  assert.deepEqual(r.removed, []);
  assert.equal(new Set(r.wrote).size, r.wrote.length, JSON.stringify(r.wrote));
});

test("a quote of a command counts when the command the judge ran starts with it; one it did not run is dropped", (t) => {
  const repo = tempDir(t);
  const run = { answer: "", commands: [{ command: "npm test 2>&1 | tail -15", output: "ℹ pass 3\nℹ fail 0" }] };

  assert.equal(quoteProblem({ command: "npm test", output: "pass 3" }, repo, run), undefined);
  assert.equal(quoteProblem({ command: "npm  test 2>&1 | tail -15", output: "pass 3" }, repo, run), undefined, "the whole command");
  assert.match(String(quoteProblem({ command: "npm run lint", output: "pass 3" }, repo, run)), /did not run npm run lint/);
  // A prefix that is not a whole word, or no command at all, names nothing the judge ran.
  assert.match(String(quoteProblem({ command: "npm tes", output: "pass 3" }, repo, run)), /did not run/);
  assert.match(String(quoteProblem({ command: " ", output: "pass 3" }, repo, run)), /did not run/);
  assert.match(String(quoteProblem({ command: "npm test", output: "pass 99" }, repo, run)), /did not print that/);

  // Any command of a ; or && chain the judge ran counts; one inside quotes is no command of the chain.
  const chain = {
    answer: "",
    commands: [
      { command: 'git status; node --test a.test.ts && node --test b.test.ts 2>&1 | tail -3; echo "x; npm run lint"', output: "ℹ pass 3" },
    ],
  };

  for (const command of ["git status", "node --test a.test.ts", "node --test b.test.ts", "node --test b.test.ts 2>&1 | tail -3"])
    assert.equal(quoteProblem({ command, output: "pass 3" }, repo, chain), undefined, command);

  assert.match(String(quoteProblem({ command: "npm run lint", output: "pass 3" }, repo, chain)), /did not run/);
  assert.match(String(quoteProblem({ command: "node --test c.test.ts", output: "pass 3" }, repo, chain)), /did not run/);
  assert.deepEqual(chainOf('a \\; b && c "d && e" \\"; f'), ["a \\; b", 'c "d && e" \\"', "f"]);
});

test("a green run lth recorded on the judged HEAD counts as the suite passing; one on another HEAD, or a red one, is not used", (t) => {
  const c = cycle(t);
  const record = (fields: Record<string, unknown>) =>
    writeFileSync(
      join(c.dir(), "test-run.json"),
      JSON.stringify({ head: c.head(), command: "node --test", exit: 0, summary: "ℹ pass 3\nℹ fail 0", at: "", ...fields }),
    );
  // A judge that runs no test itself and quotes the suite's output: only the recorded run printed it.
  const skips = { FAKE_JUDGE_SKIP_TESTS: "1" };

  c.built();
  record({});

  const used = c.judge(skips);

  assert.equal(used.code, 0, JSON.stringify(used));
  assert.deepEqual(used.data.ran, []);
  assert.deepEqual(
    used.data.criteria.map((x: { verdict: string }) => x.verdict),
    ["met", "met"],
  );
  assert.equal(used.data.recorded.head, c.head(), "the verdict says the suite passed in that run");
  assert.equal(c.inputs().at(-1).recorded.summary, "ℹ pass 3\nℹ fail 0", "the judge is told");

  for (const [fields, why] of [
    [{ head: "0".repeat(40) }, "another HEAD"],
    [{ exit: 1 }, "a red run"],
    [{ command: "npm test" }, "another command"],
  ] as const) {
    record(fields);

    const r = c.judge(skips);

    assert.equal(r.data.recorded, undefined, why);
    assert.equal(c.inputs().at(-1).recorded, undefined, why);
    assert.deepEqual(
      r.data.criteria.map((x: { verdict: string }) => x.verdict),
      ["unverifiable", "unverifiable"],
      why,
    );
  }
});
