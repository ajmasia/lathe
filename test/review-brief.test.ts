import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { EXCLUSIONS, FALSE_POSITIVES, reviewPrompt } from "../src/review-brief.ts";
import { cycle } from "./harness.ts";

type T = Parameters<typeof cycle>[0];

/** A finding on a.txt's first line, as the stand-in reviewer gives it; `extra` changes any field. */
const finding = (extra: Record<string, unknown> = {}) => ({
  title: "a.txt greets the wrong world",
  severity: "blocker",
  kind: "technical",
  quote: { path: "a.txt", line: 1, text: "hello world" },
  confirm: "read a.txt",
  scenario: "a reader expects a greeting to the user",
  ...extra,
});

/** A task built and judged, ready for review; `change` makes a new commit. */
function judged(t: T) {
  const c = cycle(t);

  c.built();
  c.judge();

  let n = 0;
  const change = () => c.commit(`n${++n}.txt`, `${n}\n`, `fix(forge): n${n}`);
  const log = (e: Record<string, unknown>) =>
    appendFileSync(join(c.dir(), "events.jsonl"), `${JSON.stringify({ ...e, at: new Date().toISOString() })}\n`);

  return { ...c, change, log };
}

test("the brief defines the four severities, the 80% bar and the false positives to skip", () => {
  for (const lens of ["code", "security"] as const) {
    const prompt = reviewPrompt(lens);

    for (const s of ['"blocker"', '"should-fix"', '"nit"', '"question"']) assert.match(prompt, new RegExp(`^- ${s}:`, "m"), `${lens} ${s}`);

    assert.match(prompt, /at least 80% sure/);

    for (const [i, fp] of FALSE_POSITIVES.entries()) assert.ok(prompt.includes(`${i + 1}. ${fp}`), `${lens}: ${fp}`);
  }
});

test("only the security brief lists the numbered exclusions", () => {
  assert.ok(reviewPrompt("security").includes(`1. ${EXCLUSIONS[0]}`));
  assert.ok(reviewPrompt("security").includes(`${EXCLUSIONS.length}. ${EXCLUSIONS.at(-1)}`));
  assert.ok(!reviewPrompt("code").includes(EXCLUSIONS[0]!));
});

test("the reviewer's input lists the decisions the user answered and the findings the author declined", (t) => {
  const c = judged(t);

  c.commit("n0.txt", "0\n", "feat(forge): n0");
  c.review("code", [
    finding(),
    finding({ kind: "decision", title: "who may read it", scenario: "a stranger", quote: { path: "n0.txt", line: 1, text: "0" } }),
  ]);
  c.log({ event: "pr-opened", number: "1", answered: { unverifiable: [], decisions: ["C1-2"] } });
  c.log({ event: "queued-seen", decisions: [{ id: "Q1", doubt: "sort by date?", proposal: "by date" }] });
  c.log({ event: "queued-answered", ids: ["Q1"], by: "send" });
  c.change();
  c.review("code", [], {}, { "C1-1": "the greeting is right" });

  const { decided, raised } = c.inputs().at(-1);

  assert.deepEqual(
    decided.answered.map((d: { id: string }) => d.id),
    ["C1-2", "Q1"],
  );
  assert.deepEqual(decided.declined, [
    {
      id: "C1-1",
      title: "a.txt greets the wrong world",
      scenario: "a reader expects a greeting to the user",
      why: "the greeting is right",
    },
  ]);
  assert.deepEqual(raised, [], "an answered decision no longer waits for the user");
});

test("a finding that repeats an answered decision or a declined finding with no new evidence is dropped", (t) => {
  const c = judged(t);
  const decision = finding({
    kind: "decision",
    title: "who may read it",
    scenario: "a stranger",
    quote: { path: "n0.txt", line: 1, text: "0" },
  });

  c.change();
  c.commit("n0.txt", "0\n", "feat(forge): n0");
  c.review("code", [finding(), decision]);
  c.log({ event: "pr-opened", number: "1", answered: { unverifiable: [], decisions: ["C1-2"] } });
  c.log({ event: "queued-seen", decisions: [{ id: "Q1", doubt: "sort by date?", proposal: "by date" }] });
  c.log({ event: "queued-answered", ids: ["Q1"], by: "send" });
  c.change();

  const ran = c.review(
    "code",
    [
      finding({ repeats: "C1-1" }),
      { ...decision, repeats: "C1-2" },
      finding({
        kind: "decision",
        title: "sort by name instead",
        // Nothing new: with a scenario, it would reach the user (#186).
        scenario: "",
        quote: { path: "n0.txt", line: 1, text: "0" },
        repeats: "Q1",
      }),
    ],
    {},
    { "C1-1": "the greeting is right" },
  );

  assert.equal(ran.code, 0, JSON.stringify(ran));

  const why = c.sealed("review-code.json").dropped.map((d: { why: string }) => d.why);

  assert.deepEqual(why, [
    "it repeats C1-1 with no new scenario",
    "it repeats C1-2 with no new scenario",
    "it repeats Q1, which the user answered",
  ]);
});

test("the security lens sets aside a finding that matches a numbered exclusion, naming it", (t) => {
  const c = judged(t);

  assert.equal(c.review("security", [finding({ exclusion: 9 })]).code, 0);
  assert.deepEqual(c.sealed("review-security.json").dropped.at(-1).why, `security exclusion 9: ${EXCLUSIONS[8]}`);

  c.change();
  assert.equal(c.review("security", [finding({ exclusion: 99 })]).code, 3, "an exclusion that does not exist sets nothing aside");
});

test("each finding carries its bug class, and one of an earlier finding's file, class and title is marked as a repeat", (t) => {
  const c = judged(t);

  c.review("code", [finding({ class: "Missing-Case" })]);
  c.change();
  c.review("code", [
    finding({ class: "missing-case", title: "a.txt still greets the wrong world", scenario: "another reader" }),
    finding({
      class: "fail-open",
      title: "the world greeted wrongly",
      scenario: "other",
      quote: { path: "a.txt", line: 1, text: "hello world" },
    }),
  ]);

  const found = c.sealed("review-code.json").findings.filter((f: { id: string }) => f.id.startsWith("C2"));

  assert.deepEqual(
    found.map((f: { class: string; repeat?: string }) => [f.class, f.repeat]),
    [
      ["missing-case", "C1-1"],
      ["fail-open", undefined],
    ],
  );
});

test("what is decided under one lens reaches the other, and a different answer is given, never the proposal turned down", (t) => {
  const c = judged(t);

  c.commit("n0.txt", "0\n", "feat(forge): n0");
  c.review("code", [
    finding(),
    finding({ kind: "decision", title: "who may read it", scenario: "a stranger", quote: { path: "n0.txt", line: 1, text: "0" } }),
  ]);
  c.change();
  c.review("code", [], {}, { "C1-1": "the greeting is right" });
  c.log({ event: "pr-opened", number: "1", answered: { unverifiable: [], decisions: ["C1-2"] } });
  c.log({ event: "queued-seen", decisions: [{ id: "Q1", doubt: "sort by date?", proposal: "by date" }] });
  c.log({ event: "queued-answered", ids: ["Q1"], by: "send", answer: "the user's, sent with lth work send: by name" });
  c.review("security");

  const { decided } = c.inputs().at(-1);

  assert.deepEqual(
    decided.answered.map((d: { id: string }) => d.id),
    ["C1-2", "Q1"],
  );
  assert.equal(decided.answered[1].answer, "the user's, sent with lth work send: by name");
  assert.equal(decided.answered[1].proposal, undefined, "the proposal turned down is not given as decided");
  assert.deepEqual(
    decided.declined.map((d: { id: string }) => d.id),
    ["C1-1"],
  );
});

test("an answered decision holds back no defect on its code (S1-1)", (t) => {
  const c = judged(t);
  const decision = finding({ kind: "decision", title: "who may read it", scenario: "a stranger" });

  c.review("code", [decision]);
  c.log({ event: "pr-opened", number: "1", answered: { unverifiable: [], decisions: ["C1-1"] } });
  c.change();

  assert.equal(c.review("code", [finding()]).code, 3, "the defect on the decision's line blocks");
  assert.equal(c.sealed("review-code.json").findings[0].title, "a.txt greets the wrong world");
});

test("a finding that repeats what the other lens settled, with no new scenario, is dropped (C2-1)", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);
  c.change();
  c.review("code", [], {}, { "C1-1": "the greeting is right" });

  assert.equal(c.review("security", [finding({ repeats: "C1-1" }), finding({ title: "a leak", scenario: "a stranger reads it" })]).code, 3);
  assert.deepEqual(
    c.sealed("review-security.json").dropped.map((d: { why: string }) => d.why),
    ["it repeats C1-1 with no new scenario"],
  );
  assert.deepEqual(
    c.sealed("review-security.json").findings.map((f: { title: string }) => f.title),
    ["a leak"],
    "another defect on that code is its own",
  );
});
