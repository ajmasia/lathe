import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { specHash } from "../src/judge.ts";
import { LENSES, MAX_ROUNDS, parseDeclined, reviewGate, reviewPrompt } from "../src/review.ts";
import { git, lth } from "./helpers.ts";
import { built } from "./cycle.ts";
import { cycle } from "./harness.ts";

type T = Parameters<typeof cycle>[0];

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

/** A task built and judged, ready for its review rounds. */
function judged(t: T) {
  const c = cycle(t);

  c.built();
  c.judge();

  const sealed = (lens: string) => c.sealed(`review-${lens}.json`);
  const ids = (lens: string) => sealed(lens).findings.map((f: { id: string }) => f.id);
  const dropped = (lens: string) => sealed(lens).dropped.map((d: { why: string }) => d.why);
  const gate = () => reviewGate(c.dir(), "6", c.head(), specHash(c.mem.hub, "6"), LENSES);

  return { ...c, sealed, ids, dropped, gate };
}

test("the whole cycle through lth: a planted defect is kept, sealed with HEAD, and stops the pull request", (t) => {
  const { env, repo, taskDir, create, home } = built(t);
  const log = join(home, "agent.log");

  lth(repo, env, "judge", "6");

  const r = lth(
    repo,
    { ...env, FAKE_REVIEW_LENS: "code", FAKE_REVIEW_FINDINGS: JSON.stringify([finding()]) },
    "review",
    "6",
    "--lens",
    "code",
  );
  const sealed = JSON.parse(readFileSync(join(taskDir, "review-code.json"), "utf8"));

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /C1-1 a\.txt greets the wrong world/, "the agent is told what to fix");
  assert.match(r.json.hint ?? "", /once the lenses lth review 6 names pass, lth judge 6/, "the judge runs once, after the lenses");
  assert.equal(sealed.head, git(repo, env, "rev-parse", "HEAD"));
  assert.equal(sealed.findings[0].id, "C1-1");

  lth(repo, { ...env, FAKE_AGENT_LOG: log }, "review", "6", "--lens", "security");

  // What the reviewer was started with, as the agent got it: it reads and runs nothing, no shell.
  const args = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!) as string[];

  assert.ok(args.includes("--tools=Read,Grep,Glob"), JSON.stringify(args));
  assert.ok(args.includes("--setting-sources="), JSON.stringify(args));
  assert.equal(
    // The settings name Bash only in the read hook's matcher; the prompt is the reviewer's instructions.
    args.filter((a) => !/^--(settings|system-prompt)=/.test(a)).find((a) => /\bBash\b/.test(a)),
    undefined,
    "no shell, in any form",
  );

  const refused = create();

  assert.equal(refused.code, 3);
  assert.equal(refused.json.data, undefined, "no preview");
});

test("a pull request needs both lenses, on this commit, with nothing technical left to fix", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);

  assert.ok(c.gate().problem, "no security review");

  c.review("security");

  assert.ok(c.gate().problem, "C1-1 is still to fix");

  c.review("code", [], {}, { "C1-1": "the product's wording" });

  assert.equal(c.gate().problem, undefined);

  c.commit("c.txt", "c\n");

  assert.ok(c.gate().problem, "a commit after the review makes it stale");
});

test("a finding whose quote is not in the code, or that says nothing about how to confirm it, is dropped", (t) => {
  const c = judged(t);
  const r = c.review("code", [
    finding({ quote: { path: "a.txt", line: 1, text: "goodbye" } }),
    finding({ title: "no way to tell", confirm: "" }),
  ]);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(c.sealed("code").dropped.length, 2);
  assert.deepEqual(c.ids("code"), []);
});

test("a finding still in the code stays open whatever the next round says; a settled one needs a new scenario to come back", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);

  // Raised again: C1-1 is still in the code, so it stays open, and the repeat is dropped.
  assert.equal(c.review("code", [finding()]).code, 3);
  assert.deepEqual(c.dropped("code"), ["the same as C1-1, still open"]);
  assert.deepEqual(c.ids("code"), ["C1-1"]);

  // Declined, it is settled: raised again with the same scenario it is dropped, with a new one it is kept.
  assert.equal(c.review("code", [finding()], {}, { "C1-1": "the product's wording" }).code, 0);
  assert.deepEqual(c.dropped("code"), ["it repeats C1-1 with no new scenario"]);
  assert.equal(c.review("code", [finding({ scenario: "a screen reader reads it twice", repeats: "C1-1" })]).code, 3);
  assert.equal(c.sealed("code").findings[0].repeats, "C1-1");
});

test("the reviewer is told which earlier findings were fixed and which the author declined, and why", (t) => {
  const c = judged(t);

  c.review("code", [finding(), finding({ title: "second", quote: { path: "a.txt", line: 1, text: "hello" }, scenario: "other" })]);
  c.commit("b.txt", "b\n");
  c.review("code", [], {}, { "C1-2": "greeting is the product's wording" });

  const given = c
    .inputs()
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
  writeFileSync(join(c.repo, "a.txt"), "hello user\n");
  git(c.repo, c.env, "commit", "-q", "-am", "fix(forge): greet the user");
  c.review("code", [], {
    FAKE_REVIEW_RESOLVED: JSON.stringify([
      { id: "C1-1", fixed: true, quote: { path: "a.txt", line: 1, text: "hello user" }, why: "it greets the user" },
    ]),
  });

  const after = c.sealed("code");

  assert.equal(after.earlier.find((e: { id: string }) => e.id === "C1-1").status, "fixed: it greets the user");
  assert.equal(after.earlier.find((e: { id: string }) => e.id === "C1-2").status, "declined: greeting is the product's wording");
  assert.deepEqual(after.findings, []);
  assert.equal(c.review("code", [], {}, { "C9-9": "x" }).code, 3, "no such finding to decline");
});

test("an open finding stays open when its line only changes, or when the reviewer claims a fix it cannot quote", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);
  writeFileSync(join(c.repo, "a.txt"), "# greeting\n\nhello  world\n");
  git(c.repo, c.env, "commit", "-q", "-am", "docs(forge): a heading");

  // A quote a few lines off is still the code's; a claimed fix with an invented quote is not a fix.
  const r = c.review("code", [finding({ title: "off by two", quote: { path: "a.txt", line: 3, text: "# greeting" }, scenario: "new" })], {
    FAKE_REVIEW_RESOLVED: JSON.stringify([{ id: "C1-1", fixed: true, quote: { path: "a.txt", line: 1, text: "no such fix" } }]),
  });

  assert.equal(r.code, 3);
  assert.deepEqual(c.sealed("code").dropped, []);
  assert.deepEqual(c.ids("code"), ["C2-1", "C1-1"]);
  assert.equal(c.sealed("code").earlier[0].status, "open");
});

test("after three rounds with findings to fix, the task is blocked and goes to the user; a clean round starts the count again", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);

  assert.equal(c.state().reviewRounds.code, 1);
  assert.equal(c.review("code", [], {}, { "C1-1": "wording" }).code, 0);
  assert.equal(c.state().reviewRounds, undefined, "a clean round");

  // A new finding, then rounds that say nothing: it stays open, and each round counts.
  c.review("code", [finding({ scenario: "s2", repeats: "C1-1" })]);
  c.review("code");

  assert.equal(c.state().reviewRounds.code, 2);
  assert.equal(c.review("code").code, 3);
  assert.equal(c.state().state, "blocked");
  assert.equal(c.review("code").code, 3, "a blocked task is not reviewed");
  assert.equal(c.sealed("code").round, 3);
});

test("an unblock the user did not approve keeps the review's count: the next round with findings blocks it again", (t) => {
  const c = judged(t);

  for (let i = 0; i < 3; i++) c.review("code", [finding({ scenario: `s${i}` })]);

  assert.equal(c.state().state, "blocked");

  const preview = c.move("6", "built");

  assert.equal(preview.code, 3);
  assert.equal(preview.data.found.event, "reviewed");
  assert.equal(preview.data.found.findings.length, 3, "the three still to fix that blocked it, by title");
  assert.equal(c.state().reviewRounds.code, 3);
  assert.match(c.review("code", [finding({ scenario: "s9" })]).error ?? "", /the unblock was not approved/);
  assert.equal(c.state().state, "blocked");

  c.move("6", "built", { approve: c.move("6", "built").data.hash });
  assert.equal(c.state().reviewRounds, undefined);
});

test("ids never repeat, even after a clean round", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);
  c.review("code", [], {}, { "C1-1": "wording" });
  c.review("code", [finding({ title: "another", scenario: "other", repeats: "C1-1" })]);

  assert.deepEqual(c.ids("code"), ["C3-1"]);
});

test("a decision cannot be declined, a decline needs a reason, and a different defect on the same line is its own finding", (t) => {
  const c = judged(t);

  c.review("security", [finding({ kind: "decision" })]);

  assert.equal(c.review("security", [], {}, { "S1-1": "not needed" }).code, 3, "a decision is the user's");
  assert.equal(c.sealed("security").round, 1, "nothing ran");

  c.review("code", [finding()]);

  assert.equal(c.review("code", [], {}, { "C1-1": "" }).code, 3, "no reason");
  assert.equal(c.sealed("code").round, 1, "nothing ran");

  // Same line as the open C1-1, another scenario: a second defect, kept.
  c.review("code", [finding({ title: "and it is never translated", scenario: "a Spanish reader sees English" })]);

  assert.deepEqual(c.ids("code"), ["C2-1", "C1-1"]);
});

test("a declined finding raised again with its own scenario is dropped, even when another finding shares its line", (t) => {
  const c = judged(t);

  c.review("code", [finding(), finding({ title: "second", scenario: "scenario B" })]);
  c.review("code", [], {}, { "C1-2": "x; see the notes" });
  c.review("code", [finding({ title: "second again", scenario: "scenario B" })]);

  assert.deepEqual(c.dropped("code"), ["it repeats C1-2 with no new scenario"]);
  assert.equal(c.sealed("code").earlier.find((e: { id: string }) => e.id === "C1-2").status, "declined: x; see the notes");
});

test("a declined finding reworded by a new reviewer is still a repeat, unless it names it; a path is one spelling", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);
  c.review("code", [], {}, { "C1-1": "wording" });

  // Reworded, through ./a.txt: still C1-1, dropped.
  c.review("code", [finding({ quote: { path: "./a.txt", line: 1, text: "hello world" }, scenario: "readers expect their own name" })]);

  assert.deepEqual(c.dropped("code"), ["it repeats C1-1 with no new scenario"]);

  // Named, with a new scenario: kept, on a.txt.
  c.review("code", [
    finding({ quote: { path: "./a.txt", line: 1, text: "hello world" }, scenario: "it breaks the screen reader", repeats: "C1-1" }),
  ]);

  assert.equal(c.sealed("code").findings[0].quote.path, "a.txt");
});

test("of two settled findings on one line, the one named comes back; the same text far off is other code", (t) => {
  const c = judged(t);

  c.review("code", [finding(), finding({ title: "second", scenario: "scenario B" })]);
  c.review("code", [], {}, { "C1-1": "a", "C1-2": "b" });
  c.review("code", [finding({ title: "second, again", scenario: "scenario C", repeats: "C1-2" })]);

  assert.equal(c.sealed("code").findings[0]?.repeats, "C1-2");

  // The same text eleven lines down, unrelated: kept.
  writeFileSync(join(c.repo, "a.txt"), "hello world\n" + "x\n".repeat(9) + "hello world\n");
  git(c.repo, c.env, "commit", "-q", "-am", "feat(forge): another greeting");
  c.review("code", [finding({ title: "far off", quote: { path: "a.txt", line: 11, text: "hello world" }, scenario: "unrelated" })]);

  assert.equal(c.sealed("code").findings.filter((f: { title: string }) => f.title === "far off").length, 1);
});

test("decisions and declined defects reach the user in the preview: a decision carried from round to round, a decline with its reason", (t) => {
  const c = judged(t);
  const decision = finding({
    kind: "decision",
    title: "who may read it",
    quote: { path: join(c.repo, "a.txt"), line: 1, text: "hello world" },
  });

  assert.equal(c.review("security", [decision]).code, 3);
  assert.equal(c.sealed("security").findings[0].quote.path, "a.txt", "a quote by absolute path is the same file");

  // Rounds that do not mention it keep it; with nothing to fix, none of them counts.
  c.review("security");
  c.review("security");
  c.review("code", [finding()]);
  c.review("code", [], {}, { "C1-1": "only a test file" });
  c.push();

  const preview = c.pr();

  assert.equal(preview.code, 3);
  assert.ok(preview.data.hash);
  assert.deepEqual(preview.data.decisions, [
    { id: "S1-1", title: "who may read it", scenario: "a reader expects a greeting to the user" },
    {
      id: "C1-1",
      title: "a.txt greets the wrong world",
      scenario: "a reader expects a greeting to the user",
      declined: "only a test file",
    },
  ]);
  assert.deepEqual(
    preview.data.reviews.map((s: { lens: string; round: number }) => [s.lens, s.round]),
    [
      ["code", 2],
      ["security", 1],
    ],
  );
});

test("a review does not undo a move made while it ran", (t) => {
  const c = judged(t);

  c.review("code", [finding()], { FAKE_REVIEW_MOVES: "blocked" });

  assert.equal(c.state().state, "blocked");
  assert.equal(c.state().reviewRounds.code, 1);
});

test("a reviewer that plants a file next to the sandbox's scratch has its review thrown away, and nothing is left", (t) => {
  const c = judged(t);

  assert.equal(c.review("code", [], { FAKE_JUDGE_WRITES: "sandbox-planted" }).code, 3);
  assert.ok(!existsSync(join(c.dir(), "review-code.json")));
  assert.match(c.events(), /"event":"review-wrote","lens":"code","what":"files: \.claude\/settings\.json"/);
  assert.ok(!existsSync(join(c.repo, ".claude")));
});

test("a reviewer that changes the checkout has its review thrown away", (t) => {
  const c = judged(t);

  assert.equal(c.review("code", [], { FAKE_JUDGE_WRITES: "file" }).code, 3);
  assert.ok(!existsSync(join(c.dir(), "review-code.json")));
  assert.match(c.events(), /"event":"review-wrote","lens":"code","what":"files: a\.txt"/);
});

test("the reviewer reads and runs nothing: no shell, and the same subagent mechanics as the judge", (t) => {
  const c = judged(t);

  c.review("security");

  const args = c.asked.at(-1)!;

  assert.ok(args.includes("--tools=Read,Grep,Glob"));
  assert.ok(args.includes("--setting-sources="));

  for (const file of ["judge.ts", "review.ts"]) {
    const source = readFileSync(join(import.meta.dirname, "..", "src", file), "utf8");

    assert.match(source, /import \{[^}]*\bquoteProblem\b[^}]*\bwatchedRun\b[^}]*\} from "\.\/inspect\.ts"/, file);
  }
});

test("--declined is read by id: a reason may hold a semicolon, and an id with no reason is kept so the review refuses it", () => {
  assert.deepEqual(parseDeclined("C1-2=x; see the notes"), { "C1-2": "x; see the notes" });
  assert.deepEqual(parseDeclined("C1-1=not needed; S2-1=out of scope"), { "C1-1": "not needed", "S2-1": "out of scope" });
  assert.deepEqual(parseDeclined("C1-1"), { "C1-1": "" });
  assert.deepEqual(parseDeclined("C1-1=; C1-2=why"), { "C1-1": "", "C1-2": "why" });
  assert.deepEqual(parseDeclined(undefined), {});
});

test("the agent's own folder that a review run created is removed and recorded", (t) => {
  const c = judged(t);
  const r = c.review("code", [], { FAKE_JUDGE_WRITES: "sandbox" });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.ok(!existsSync(join(c.repo, ".claude")));
  assert.deepEqual(c.sealed("code").removed, [".claude"]);
  assert.match(c.events(), /"event":"review-removed","lens":"code","what":\[".claude"\]/);
});

test("the reviewer is asked for every finding of its lens in one round, ordered by severity", () => {
  for (const lens of ["code", "security"] as const) {
    const prompt = reviewPrompt(lens);

    assert.match(prompt, /every finding .* in this one round/s, lens);
    assert.match(prompt, /ordered by severity, P1 first/, lens);
  }
});

test("a decision already open is given to the reviewer as raised, and raised again it keeps its id and is carried", (t) => {
  const c = judged(t);
  const decision = finding({ kind: "decision", title: "who may read it" });
  const lastInput = () => c.inputs().at(-1);

  c.review("security", [decision]);

  // Reworded with a new scenario and named in "repeats": still S1-1, not a new decision.
  c.review("security", [{ ...decision, scenario: "a stranger reads it", repeats: "S1-1" }]);

  assert.deepEqual(
    lastInput().raised.map((r: { id: string }) => r.id),
    ["S1-1"],
    "the reviewer is told it was raised",
  );
  assert.deepEqual(c.ids("security"), ["S1-1"]);

  // Another decision on the same line, not named: a decision of its own, and the answer names both.
  const other = c.review("security", [{ ...decision, title: "should it be cached", scenario: "two users share it" }]);

  assert.deepEqual(c.ids("security"), ["S3-1", "S1-1"]);
  assert.match(other.error ?? "", /S3-1, S1-1 wait for the user's decision/);

  // The other lens is told of it too, and raising it there adds no decision of its own.
  c.review("code", [{ ...decision, repeats: "S1-1" }]);

  assert.deepEqual(
    lastInput().raised.map((r: { id: string }) => r.id),
    ["S3-1", "S1-1"],
  );
  assert.deepEqual(c.ids("code"), []);

  // Only a decision is carried: a defect that names one in "repeats" is a finding to fix.
  c.review("code", [finding({ title: "and it leaks", scenario: "the log shows it", repeats: "S1-1" })]);

  assert.deepEqual(c.ids("code"), ["C2-1"]);

  c.review("code", [], {}, { "C2-1": "only a test file" });

  assert.deepEqual(
    c.gate().decisions.map((d) => d.id),
    ["S3-1", "S1-1"],
    "the preview shows each once",
  );
});

test("a round whose only findings are carried decisions is clean: it uses no round and never blocks", (t) => {
  const c = judged(t);
  const decision = finding({ kind: "decision", title: "who may read it" });

  assert.equal(c.review("security", [decision]).code, 3, "a new decision is the user's to see");

  for (let i = 0; i < MAX_ROUNDS + 1; i++) {
    const r = c.review("security", i % 2 === 0 ? [] : [{ ...decision, scenario: `round ${i}`, repeats: "S1-1" }]);

    assert.equal(r.code, 0, JSON.stringify(r));
  }

  assert.equal(c.state().state, "built");
  assert.equal(c.state().reviewRounds, undefined, "no round used");
  assert.deepEqual(c.ids("security"), ["S1-1"]);
});

test("a round's findings are numbered by severity, P1 first", (t) => {
  const c = judged(t);

  c.review("code", [finding({ title: "minor", severity: "P3" }), finding({ title: "worst", severity: "P1", scenario: "other" })]);

  assert.deepEqual(
    c.sealed("code").findings.map((f: { id: string; title: string }) => [f.id, f.title]),
    [
      ["C1-1", "worst"],
      ["C1-2", "minor"],
    ],
  );
});

test("the review's answer names the decisions that wait for the user, also in a round with defects to fix", (t) => {
  const c = judged(t);
  const r = c.review("code", [finding(), finding({ kind: "decision", title: "who may read it", scenario: "other" })]);

  assert.equal(r.code, 3);
  assert.match(r.error ?? "", /C1-1 a\.txt greets the wrong world/);
  assert.match(r.error ?? "", /C1-2 wait for the user's decision/);

  // Fixed, the round is clean, and its answer still names the decision carried.
  const clean = c.review("code", [], { FAKE_REVIEW_RESOLVED: JSON.stringify([{ id: "C1-1", fixed: true, quote: finding().quote }]) });

  assert.equal(clean.code, 0, JSON.stringify(clean));
  assert.deepEqual(clean.data.waiting, ["C1-2"]);

  // The other lens's decisions wait for the user too, and its answer names them, after its own.
  c.review("security", [finding({ kind: "decision", title: "who may log it", scenario: "a log" })]);

  assert.deepEqual(c.review("code").data.waiting, ["C1-2", "S1-1"]);
  assert.deepEqual(c.review("security").data.waiting, ["S1-1", "C1-2"]);
});
