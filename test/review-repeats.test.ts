import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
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

/** On n0.txt, a file of its own, so it is apart from a.txt's code. */
const elsewhere = { path: "n0.txt", line: 1, text: "0" };

/** A task built and judged, with n0.txt, ready for review; `change` makes a new commit, `log` writes an event. */
function judged(t: T) {
  const c = cycle(t);

  c.built();
  c.commit("n0.txt", "0\n", "feat(forge): n0");
  c.judge();

  let n = 0;
  const change = () => c.commit(`n${++n}.txt`, `${n}\n`, `fix(forge): n${n}`);
  const log = (e: Record<string, unknown>) =>
    appendFileSync(join(c.dir(), "events.jsonl"), `${JSON.stringify({ ...e, at: new Date().toISOString() })}\n`);
  const kept = () => c.sealed("review-code.json").findings.map((f: { title: string }) => f.title);

  return { ...c, change, log, kept };
}

test("a decision on the same code as an answered one, asking something else, reaches the user; asking the same, it does not", (t) => {
  const c = judged(t);
  const decision = finding({ kind: "decision", title: "who may read it", scenario: "a stranger" });

  c.review("code", [decision]);
  c.log({ event: "pr-opened", number: "1", answered: { unverifiable: [], decisions: ["C1-1"] } });
  c.change();
  c.review("code", [{ ...decision, title: "who may write it", scenario: "a stranger writes to it" }]);

  assert.deepEqual(c.kept(), ["who may write it"]);

  c.change();
  c.review("code", [{ ...decision, title: "who reads it" }]);
  assert.match(c.sealed("review-code.json").dropped.at(-1).why, /repeats C1-1/);
});

test("a finding naming an answered queued decision, with a new scenario, reaches the user", (t) => {
  const c = judged(t);

  c.log({ event: "queued-seen", decisions: [{ id: "Q1", doubt: "sort by date?", proposal: "by date" }] });
  c.log({ event: "queued-answered", ids: ["Q1"], by: "preview" });
  c.review("code", [finding({ kind: "decision", title: "sort by name", scenario: "names repeat across dates", repeats: "Q1" })]);

  assert.deepEqual(c.kept(), ["sort by name"]);
});

test("a named repeat of the other lens's settled finding is dropped, whatever else was settled on the same code", (t) => {
  const c = judged(t);

  // Two findings settled on the same line; the reviewer names the second.
  c.review("security", [finding(), finding({ title: "a.txt leaks the world", scenario: "a leak" })]);
  c.change();
  c.review("security", [], {}, { "S1-1": "the greeting is right", "S1-2": "nothing leaks" });
  c.review("code", [finding({ title: "a.txt leaks the world", scenario: "a leak", repeats: "S1-2" })]);

  assert.deepEqual(c.kept(), []);
  assert.match(c.sealed("review-code.json").dropped[0].why, /repeats S1-2/);
});

test("the same code and class the other lens raised in an earlier round is marked as its repeat", (t) => {
  const c = judged(t);

  c.review("security", [finding({ class: "wrong-data" })]);
  c.change();
  c.review("code", [finding({ class: "wrong-data", title: "the user is not greeted", scenario: "another reader" })]);

  assert.equal(c.sealed("review-code.json").findings[0].repeat, "S1-1");
});

test("a finding naming another in `repeats` is dropped only on the same code: elsewhere it is its own", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);
  c.change();

  // The same scenario word for word, the open C1-1 named, but on other code: a blocker of its own.
  const r = c.review("code", [finding({ title: "n0.txt runs what it reads", quote: elsewhere, repeats: "C1-1" })]);

  assert.equal(r.code, 3);
  assert.ok(c.kept().includes("n0.txt runs what it reads"));
});

test("an open decision named in `repeats` from other code is not carried as it: it is a decision of its own", (t) => {
  const c = judged(t);

  c.review("code", [finding({ kind: "decision", title: "who may read it", scenario: "a stranger" })]);
  c.change();
  c.review("code", [finding({ kind: "decision", title: "who may read n0", scenario: "a stranger", quote: elsewhere, repeats: "C1-1" })]);

  assert.ok(c.kept().includes("who may read n0"), JSON.stringify(c.sealed("review-code.json").dropped));
});

test("lth marks a blocker as the repeat of a delivered one only on the same code", (t) => {
  const c = judged(t);
  const same = (extra: Record<string, unknown> = {}) => finding({ class: "injection", ...extra });

  c.review("code", [same()]);
  c.change();
  c.review("code", [same({ scenario: "s2", repeats: "C1-1" })]);
  c.change();
  c.review("code");

  const preview = c.move("6", "built", { way: "deliver" });

  c.move("6", "built", { way: "deliver", approve: preview.data.hash });
  c.change();

  // The same file, class and title, but other code: a new blocker, never taken for the delivered one.
  c.commit("a.txt", "hello world\nrun(input)\n", "feat(forge): run");

  const r = c.review("code", [same({ title: "a.txt greets the wrong world", quote: { path: "a.txt", line: 2, text: "run(input)" } })]);

  assert.equal(c.sealed("review-code.json").findings.find((f: { quote: { line: number } }) => f.quote.line === 2)?.repeat, undefined);
  assert.equal(r.code, 3, "it blocks");
});

test("a decision naming an answered one, with a new scenario, reaches the user even where a defect was settled (C1-1)", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);
  c.change();
  c.review("code", [], {}, { "C1-1": "the greeting is right" });
  c.log({ event: "queued-seen", decisions: [{ id: "Q1", doubt: "greet whom?", proposal: "the world" }] });
  c.log({ event: "queued-answered", ids: ["Q1"], by: "preview" });
  c.change();
  c.review("code", [finding({ kind: "decision", title: "greet the user by name", scenario: "a user wants their name", repeats: "Q1" })]);

  assert.deepEqual(c.kept(), ["greet the user by name"]);
});

test("with no `repeats`, a decision repeating word for word any answered one of the other lens on that code is dropped (C1-3)", (t) => {
  const c = judged(t);
  const decision = (title: string, scenario: string) => finding({ kind: "decision", title, scenario });

  c.review("security", [decision("who may read it", "a stranger reads it"), decision("who may write it", "a stranger writes to it")]);
  c.log({ event: "pr-opened", number: "1", answered: { unverifiable: [], decisions: ["S1-1", "S1-2"] } });
  c.change();
  c.review("code", [decision("may a stranger write?", "a stranger writes to it")]);

  assert.deepEqual(c.kept(), []);
});

test("the repeat mark names the latest earlier finding on that code, so one the user delivered is not taken for an older one (C1-2)", (t) => {
  const c = judged(t);
  const same = (extra: Record<string, unknown> = {}) => finding({ class: "injection", ...extra });

  c.review("code", [same()]);
  c.change();
  c.review("code", [same({ title: "a.txt runs the greeting", scenario: "s2" })]);
  c.change();
  c.review("code", [same({ title: "a.txt runs it", scenario: "s3" })]);

  assert.equal(c.sealed("review-code.json").findings.find((f: { title: string }) => f.title === "a.txt runs it").repeat, "C2-1");
});

test("a repeat is marked against the blocker the user delivered before any other finding on that code (C2-1)", (t) => {
  const c = judged(t);
  const same = (extra: Record<string, unknown> = {}) => finding({ class: "injection", ...extra });

  // A note of the other lens on the same code, and the blocker the task parks on.
  c.review("security", [same({ severity: "should-fix", title: "a.txt may run input", scenario: "a note" })]);
  c.review("code", [same()]);
  c.change();
  c.review("code", [same({ scenario: "s2", repeats: "C1-1" })]);
  c.change();
  c.review("code");

  const preview = c.move("6", "built", { way: "deliver" });

  c.move("6", "built", { way: "deliver", approve: preview.data.hash });
  c.change();

  const r = c.review("code", [same({ title: "a.txt runs input", scenario: "s5" })]);
  const raised = c.sealed("review-code.json").findings.find((f: { title: string }) => f.title === "a.txt runs input");

  assert.ok(["C1-1", "C2-1"].includes(raised.repeat), raised.repeat);
  assert.equal(r.code, 0, "a note, never parking the task again");
});

test("a question naming a declined defect on its code, with nothing new, is dropped as its repeat (C2-2)", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);
  c.change();
  c.review("code", [], {}, { "C1-1": "the greeting is right" });
  c.change();
  c.review("code", [finding({ kind: "question", repeats: "C1-1" })]);

  assert.deepEqual(c.kept(), []);
  assert.match(c.sealed("review-code.json").dropped.at(-1).why, /repeats C1-1/);
});

test("a repeat marked against the other lens's repeat of a delivered blocker is a note too (C3-1)", (t) => {
  const c = judged(t);
  const same = (extra: Record<string, unknown> = {}) => finding({ class: "injection", ...extra });

  c.review("code", [same()]);
  c.change();
  c.review("code", [same({ scenario: "s2", repeats: "C1-1" })]);
  c.change();
  c.review("code");

  const preview = c.move("6", "built", { way: "deliver" });

  c.move("6", "built", { way: "deliver", approve: preview.data.hash });
  c.change();
  // Security raises the bug again: lth marks it as the delivered one's repeat.
  assert.equal(c.review("security", [same({ title: "a.txt runs input", scenario: "s4" })]).code, 0);
  c.change();

  // Then code raises it once more: marked against security's repeat, it is still the delivered blocker.
  const r = c.review("code", [same({ title: "a.txt runs input", scenario: "s5" })]);

  assert.equal(r.code, 0, JSON.stringify(r.error));
  assert.notEqual(c.state().state, "blocked");
});
