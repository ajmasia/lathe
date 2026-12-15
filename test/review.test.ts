import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, lth, tempDir } from "./helpers.ts";
import { built } from "./cycle.ts";

type T = Parameters<typeof tempDir>[0];

/** A finding on a.txt's first line ("hello world"), as the stand-in reviewer gives it; `extra` changes any field. */
const finding = (extra: Record<string, unknown> = {}) => ({
  title: "a.txt greets the wrong world",
  severity: "P2",
  kind: "technical",
  quote: { path: "a.txt", line: 1, text: "hello world" },
  confirm: "read a.txt",
  scenario: "a reader expects a greeting to the user",
  ...extra,
});

/** Built, judged and with the reviewer answering `findings` for `lens`. */
function judged(t: T) {
  const ctx = built(t);

  lth(ctx.repo, ctx.env, "judge", "6");

  const review = (lens: string, findings: unknown[], extra: NodeJS.ProcessEnv = {}) =>
    lth(
      ctx.repo,
      { ...ctx.env, FAKE_REVIEW_LENS: lens, FAKE_REVIEW_FINDINGS: JSON.stringify(findings), ...extra },
      "review",
      "6",
      "--lens",
      lens,
    );
  const sealed = (lens: string) => JSON.parse(readFileSync(join(ctx.taskDir, `review-${lens}.json`), "utf8"));

  return { ...ctx, reviewAs: review, sealed };
}

test("a planted defect is kept, sealed with HEAD, and stops the pull request until it is fixed and reviewed again", (t) => {
  const { env, repo, reviewAs, sealed, create } = judged(t);
  const r = reviewAs("code", [finding()]);

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /1 code findings to fix \(round 1 of 3\): C1-1 a\.txt greets the wrong world/);
  assert.equal(sealed("code").head, git(repo, env, "rev-parse", "HEAD"));
  assert.equal(sealed("code").findings[0].id, "C1-1");

  reviewAs("security", []);

  assert.match(create().json.error ?? "", /the review does not allow it yet: the code review has findings to fix: C1-1/);
});

test("a finding whose quote is not in the code, or that says nothing about how to confirm it, is dropped", (t) => {
  const { reviewAs, sealed } = judged(t);
  const r = reviewAs("code", [
    finding({ quote: { path: "a.txt", line: 1, text: "goodbye" } }),
    finding({ title: "no way to tell", confirm: "" }),
  ]);

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.deepEqual(
    sealed("code").dropped.map((d: { why: string }) => d.why),
    ["a.txt:1 does not hold that text", "it says nothing about how to confirm it"],
  );
});

test("a finding still in the code stays open whatever the next round says; a settled one needs a new scenario to come back", (t) => {
  const { env, repo, reviewAs, sealed, create } = judged(t);

  reviewAs("code", [finding()]);

  // Raised again: C1-1 is still in the code, so it stays open (the real review's S1-1); a round that
  // does not mention it at all keeps it open too (the rounds test below).
  const again = reviewAs("code", [finding()]);

  assert.equal(again.code, 3);
  assert.deepEqual(
    sealed("code").dropped.map((d: { why: string }) => d.why),
    ["the same as C1-1, still open"],
  );
  assert.deepEqual(
    sealed("code").findings.map((f: { id: string }) => f.id),
    ["C1-1"],
  );

  reviewAs("security", []);

  assert.match(create().json.error ?? "", /the code review has findings to fix: C1-1/);

  // Declined, it is settled: raised again with the same scenario it is dropped, with a new one it is kept.
  const declined = lth(
    repo,
    { ...env, FAKE_REVIEW_LENS: "code", FAKE_REVIEW_FINDINGS: JSON.stringify([finding()]) },
    "review",
    "6",
    "--lens",
    "code",
    "--declined",
    "C1-1=the product's wording",
  );

  assert.equal(declined.code, 0, JSON.stringify(declined.json));
  assert.deepEqual(
    sealed("code").dropped.map((d: { why: string }) => d.why),
    ["it repeats C1-1 with no new scenario"],
  );

  const fresh = reviewAs("code", [finding({ scenario: "a screen reader reads it twice", repeats: "C1-1" })]);

  assert.equal(fresh.code, 3);
  assert.equal(sealed("code").findings[0].repeats, "C1-1");
});

test("the reviewer is told which earlier findings were fixed and which the author declined, and why", (t) => {
  const { env, repo, reviewAs, inputs, sealed } = judged(t);

  reviewAs("code", [finding(), finding({ title: "second", quote: { path: "a.txt", line: 1, text: "hello" }, scenario: "other" })]);
  writeFileSync(join(repo, "b.txt"), "b\n");
  git(repo, env, "add", "b.txt");
  git(repo, env, "commit", "-q", "-m", "feat(forge): b");
  lth(
    repo,
    { ...env, FAKE_REVIEW_LENS: "code", FAKE_REVIEW_FINDINGS: "[]" },
    "review",
    "6",
    "--lens",
    "code",
    "--declined",
    "C1-2=greeting is the product's wording",
  );

  const given = inputs()
    .filter((i) => i.kind === "review")
    .at(-1);

  assert.deepEqual(
    given.earlier.map((e: { id: string; status: string }) => [e.id, e.status]),
    [
      ["C1-1", "open"],
      ["C1-2", "declined: greeting is the product's wording"],
    ],
  );

  // The fix: only a reviewer's word, with a quote of the code that fixes it, closes it.
  writeFileSync(join(repo, "a.txt"), "hello user\n");
  git(repo, env, "commit", "-q", "-am", "fix(forge): greet the user");
  reviewAs("code", [], {
    FAKE_REVIEW_RESOLVED: JSON.stringify([
      { id: "C1-1", fixed: true, quote: { path: "a.txt", line: 1, text: "hello user" }, why: "it greets the user" },
    ]),
  });

  const after = sealed("code");

  assert.equal(after.earlier.find((e: { id: string }) => e.id === "C1-1").status, "fixed: it greets the user");
  assert.equal(after.earlier.find((e: { id: string }) => e.id === "C1-2").status, "declined: greeting is the product's wording");
  assert.deepEqual(after.findings, []);
  assert.match(lth(repo, env, "review", "6", "--lens", "code", "--declined", "C9-9=x").json.error ?? "", /no finding C9-9/);
});

test("a decision goes to the user: the preview shows it, and the user's OK on it is the answer", (t) => {
  const { env, repo, reviewAs, create } = judged(t);

  const r = reviewAs("security", [finding({ kind: "decision", title: "who may read the greeting" })]);

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /S1-1 need the user's decision/);

  reviewAs("code", []);

  const preview = create();

  assert.equal(preview.code, 3);
  assert.deepEqual(
    preview.json.data.decisions.map((d: { id: string }) => d.id),
    ["S1-1"],
  );
  assert.deepEqual(
    preview.json.data.reviews.map((s: { lens: string; round: number }) => [s.lens, s.round]),
    [
      ["code", 1],
      ["security", 1],
    ],
  );
  assert.match(preview.json.error ?? "", /need their decision/);
  assert.ok(repo && env);
});

test("a commit after the review makes it stale, and a pull request needs both lenses", (t) => {
  const { env, repo, reviewAs, create } = judged(t);

  reviewAs("code", []);

  assert.match(create().json.error ?? "", /the task has no security review/);

  reviewAs("security", []);
  writeFileSync(join(repo, "c.txt"), "c\n");
  git(repo, env, "add", "c.txt");
  git(repo, env, "commit", "-q", "-m", "feat(forge): c");
  lth(repo, env, "work", "push");
  lth(repo, env, "judge", "6");

  assert.match(create().json.error ?? "", /the code review looked at [0-9a-f]{7}, not this commit/);
});

test("after three rounds with findings to fix, the task is blocked and goes to the user; a clean round starts the count again", (t) => {
  const { env, repo, reviewAs, taskDir } = judged(t);

  assert.match(reviewAs("code", [finding()]).json.error ?? "", /round 1 of 3/);
  assert.equal(
    lth(
      repo,
      { ...env, FAKE_REVIEW_LENS: "code", FAKE_REVIEW_FINDINGS: "[]" },
      "review",
      "6",
      "--lens",
      "code",
      "--declined",
      "C1-1=wording",
    ).code,
    0,
  );

  // A new finding, then rounds that say nothing: it stays open, and each round counts.
  assert.match(reviewAs("code", [finding({ scenario: "s2", repeats: "C1-1" })]).json.error ?? "", /round 1 of 3/);
  assert.match(reviewAs("code", []).json.error ?? "", /round 2 of 3/);

  const third = reviewAs("code", []);

  assert.match(third.json.error ?? "", /after 3 code rounds[^]*blocked and goes to the user/);
  assert.equal(JSON.parse(readFileSync(join(taskDir, "state.json"), "utf8")).state, "blocked");
  assert.match(lth(repo, env, "review", "6", "--lens", "code").json.error ?? "", /the task is blocked/);
});

test("ids never repeat, even after a clean round", (t) => {
  const { env, repo, reviewAs, sealed } = judged(t);

  reviewAs("code", [finding()]);
  lth(
    repo,
    { ...env, FAKE_REVIEW_LENS: "code", FAKE_REVIEW_FINDINGS: "[]" },
    "review",
    "6",
    "--lens",
    "code",
    "--declined",
    "C1-1=wording",
  );
  reviewAs("code", [finding({ title: "another", scenario: "other", repeats: "C1-1" })]);

  assert.deepEqual(
    sealed("code").findings.map((f: { id: string }) => f.id),
    ["C3-1"],
  );
});

test("an open finding stays open when its line only changes, or when the reviewer claims a fix it cannot quote", (t) => {
  const { env, repo, reviewAs, sealed } = judged(t);

  reviewAs("code", [finding()]);
  writeFileSync(join(repo, "a.txt"), "# greeting\n\nhello  world\n");
  git(repo, env, "commit", "-q", "-am", "docs(forge): a heading");

  // A quote a few lines off is still the code's; a claimed fix with an invented quote is not a fix.
  const r = reviewAs("code", [finding({ title: "off by two", quote: { path: "a.txt", line: 3, text: "# greeting" }, scenario: "new" })], {
    FAKE_REVIEW_RESOLVED: JSON.stringify([{ id: "C1-1", fixed: true, quote: { path: "a.txt", line: 1, text: "no such fix" } }]),
  });

  assert.equal(r.code, 3);
  assert.deepEqual(sealed("code").dropped, []);
  assert.deepEqual(
    sealed("code").findings.map((f: { id: string }) => f.id),
    ["C2-1", "C1-1"],
  );
  assert.equal(sealed("code").earlier[0].status, "open");
});

test("a decision is carried from round to round until the preview, and a finding quoted by absolute path is the same file", (t) => {
  const { repo, reviewAs, sealed, create } = judged(t);

  reviewAs("security", [
    finding({ kind: "decision", title: "who may read it", quote: { path: join(repo, "a.txt"), line: 1, text: "hello world" } }),
  ]);

  assert.equal(sealed("security").findings[0].quote.path, "a.txt");

  // Rounds that do not mention it keep it.
  reviewAs("security", []);
  reviewAs("security", []);
  reviewAs("code", []);

  assert.deepEqual(
    create().json.data.decisions.map((d: { id: string }) => d.id),
    ["S1-1"],
  );
});

test("a decision cannot be declined, a decline needs a reason, and a different defect on the same line is its own finding", (t) => {
  const { env, repo, reviewAs, sealed } = judged(t);
  const decline = (lens: string, text: string) =>
    lth(repo, { ...env, FAKE_REVIEW_LENS: lens, FAKE_REVIEW_FINDINGS: "[]" }, "review", "6", "--lens", lens, "--declined", text);

  reviewAs("security", [finding({ kind: "decision" })]);

  assert.match(decline("security", "S1-1=not needed").json.error ?? "", /S1-1 is a decision: only the user answers it/);

  reviewAs("code", [finding()]);

  assert.match(decline("code", "C1-1=").json.error ?? "", /declining C1-1 needs a reason/);
  assert.match(decline("code", "C1-1").json.error ?? "", /declining C1-1 needs a reason/);

  // Same line as the open C1-1, another scenario: a second defect, kept.
  reviewAs("code", [finding({ title: "and it is never translated", scenario: "a Spanish reader sees English" })]);

  assert.deepEqual(
    sealed("code").findings.map((f: { id: string }) => f.id),
    ["C2-1", "C1-1"],
  );
});

test("a declined finding raised again with its own scenario is dropped, even when another finding shares its line", (t) => {
  const { env, repo, reviewAs, sealed } = judged(t);

  reviewAs("code", [finding(), finding({ title: "second", scenario: "scenario B" })]);
  lth(
    repo,
    { ...env, FAKE_REVIEW_LENS: "code", FAKE_REVIEW_FINDINGS: "[]" },
    "review",
    "6",
    "--lens",
    "code",
    "--declined",
    "C1-2=x; see the notes",
  );
  reviewAs("code", [finding({ title: "second again", scenario: "scenario B" })]);

  assert.deepEqual(
    sealed("code").dropped.map((d: { why: string }) => d.why),
    ["it repeats C1-2 with no new scenario"],
  );
  assert.equal(sealed("code").earlier.find((e: { id: string }) => e.id === "C1-2").status, "declined: x; see the notes");
});

test("a review does not undo a move made while it ran", (t) => {
  const { reviewAs, taskDir } = judged(t);

  reviewAs("code", [finding()], { FAKE_REVIEW_MOVES: "blocked" });

  const state = JSON.parse(readFileSync(join(taskDir, "state.json"), "utf8"));

  assert.equal(state.state, "blocked");
  assert.equal(state.reviewRounds.code, 1);
});

test("a declined finding reworded by a new reviewer is still a repeat, unless it names it; a path is one spelling", (t) => {
  const { env, repo, reviewAs, sealed } = judged(t);

  reviewAs("code", [finding()]);
  lth(
    repo,
    { ...env, FAKE_REVIEW_LENS: "code", FAKE_REVIEW_FINDINGS: "[]" },
    "review",
    "6",
    "--lens",
    "code",
    "--declined",
    "C1-1=wording",
  );

  // Reworded, through ./a.txt: still C1-1, dropped.
  reviewAs("code", [finding({ quote: { path: "./a.txt", line: 1, text: "hello world" }, scenario: "readers expect their own name" })]);

  assert.deepEqual(
    sealed("code").dropped.map((d: { why: string }) => d.why),
    ["it repeats C1-1 with no new scenario"],
  );

  // Named, with a new scenario: kept, on a.txt.
  reviewAs("code", [
    finding({ quote: { path: "./a.txt", line: 1, text: "hello world" }, scenario: "it breaks the screen reader", repeats: "C1-1" }),
  ]);

  assert.equal(sealed("code").findings[0].quote.path, "a.txt");
});

test("of two settled findings on one line, the one named comes back; the same text far off is other code", (t) => {
  const { env, repo, reviewAs, sealed } = judged(t);

  reviewAs("code", [finding(), finding({ title: "second", scenario: "scenario B" })]);
  lth(
    repo,
    { ...env, FAKE_REVIEW_LENS: "code", FAKE_REVIEW_FINDINGS: "[]" },
    "review",
    "6",
    "--lens",
    "code",
    "--declined",
    "C1-1=a; C1-2=b",
  );
  reviewAs("code", [finding({ title: "second, again", scenario: "scenario C", repeats: "C1-2" })]);

  assert.equal(sealed("code").findings[0]?.repeats, "C1-2");

  // The same text eleven lines down, unrelated: kept.
  writeFileSync(join(repo, "a.txt"), "hello world\n" + "x\n".repeat(9) + "hello world\n");
  git(repo, env, "commit", "-q", "-am", "feat(forge): another greeting");
  reviewAs("code", [finding({ title: "far off", quote: { path: "a.txt", line: 11, text: "hello world" }, scenario: "unrelated" })]);

  assert.deepEqual(sealed("code").findings.filter((f: { title: string }) => f.title === "far off").length, 1);
});

test("a technical finding the author declined reaches the user in the preview, with the reason", (t) => {
  const { env, repo, reviewAs, create } = judged(t);

  reviewAs("security", [finding()]);
  lth(
    repo,
    { ...env, FAKE_REVIEW_LENS: "security", FAKE_REVIEW_FINDINGS: "[]" },
    "review",
    "6",
    "--lens",
    "security",
    "--declined",
    "S1-1=only a test file",
  );
  reviewAs("code", []);

  const preview = create();

  assert.deepEqual(preview.json.data.decisions, [
    {
      id: "S1-1",
      title: "a.txt greets the wrong world",
      scenario: "a reader expects a greeting to the user",
      declined: "only a test file",
    },
  ]);
});

test("a reviewer that changes the checkout has its review thrown away", (t) => {
  const { reviewAs, taskDir } = judged(t);
  const r = reviewAs("code", [], { FAKE_JUDGE_WRITES: "file" });

  assert.match(r.json.error ?? "", /the code reviewer changed the checkout \(files: a\.txt\)/);
  assert.throws(() => readFileSync(join(taskDir, "review-code.json")));
});

test("the reviewer reads and runs nothing: no shell, and the same subagent mechanics as the judge", (t) => {
  const { env, repo, home } = judged(t);
  const log = join(home, "agent.log");

  lth(repo, { ...env, FAKE_AGENT_LOG: log }, "review", "6", "--lens", "security");

  const args = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!) as string[];

  assert.ok(args.includes("--tools=Read,Grep,Glob"));
  assert.ok(args.includes("--setting-sources="));

  for (const file of ["judge.ts", "review.ts"]) {
    const source = readFileSync(join(import.meta.dirname, "..", "src", file), "utf8");

    assert.match(source, /import \{[^}]*\bquoteProblem\b[^}]*\bwatchedRun\b[^}]*\} from "\.\/inspect\.ts"/, file);
  }
});
