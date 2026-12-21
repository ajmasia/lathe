import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { git, lth, tempDir } from "./helpers.ts";
import { chainOf, quoteProblem } from "../src/inspect.ts";
import { built } from "./cycle.ts";
import { cycle } from "./harness.ts";
import { gate } from "./harness-judge.ts";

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
