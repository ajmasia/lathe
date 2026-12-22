import { test } from "node:test";
import assert from "node:assert/strict";
import { specHash } from "../src/inspect.ts";
import { reviewGate } from "../src/review-gate.ts";
import { readEvents } from "../src/metrics.ts";
import { dropTask } from "../src/work.ts";
import { cycle } from "./harness.ts";

type T = Parameters<typeof cycle>[0];

const finding = (extra: Record<string, unknown> = {}) => ({
  title: "a.txt greets the wrong world",
  severity: "blocker",
  kind: "technical",
  quote: { path: "a.txt", line: 1, text: "hello world" },
  confirm: "read a.txt",
  scenario: "a reader expects a greeting to the user",
  ...extra,
});

/** A task built and judged, ready for its review rounds, with a way to make a new commit. */
function judged(t: T) {
  const c = cycle(t);

  c.built();
  c.judge();

  let n = 0;
  const change = () => c.commit(`n${++n}.txt`, `${n}\n`, `fix(forge): n${n}`);

  return { ...c, change };
}

const refuting = { FAKE_VERIFY: JSON.stringify({ "a.txt greets the wrong world": "refuted" }) };

test("a blocker refuted in one round is in the preview after a later round, with its reason, and the next reviewer is told of it", (t) => {
  const c = judged(t);

  c.review("code", [finding()], refuting);
  c.review("security");
  c.change();
  c.review("code");
  c.review("security");

  const gate = reviewGate(c.dir(), "6", c.head(), specHash(c.mem.hub, "6"), ["code", "security"]);

  assert.deepEqual(
    gate.notes?.map((n) => [n.id, n.note]),
    [["C1-1", "refuted: the verifier: refuted"]],
  );

  const brief = c
    .inputs()
    .filter((i: { kind: string; lens?: string }) => i.kind === "review" && i.lens === "code")
    .at(-1) as { decided: { refuted?: { id: string; why: string }[] } };

  assert.deepEqual(brief.decided.refuted, [
    {
      id: "C1-1",
      title: "a.txt greets the wrong world",
      scenario: "a reader expects a greeting to the user",
      why: "the verifier: refuted",
    },
  ]);

  // Raised again as it was, on the same code: set aside, as a declined one is.
  c.change();
  c.review("code", [finding()]);
  assert.equal(c.sealed("review-code.json").findings.length, 0);
});

test("the preview lists the refuted and unproven findings of a lens the tier does not ask for", (t) => {
  const c = judged(t);

  c.review("code");
  c.review("security", [finding(), finding({ title: "unproven one", class: "leak", scenario: "u" })], {
    FAKE_VERIFY: JSON.stringify({ "a.txt greets the wrong world": "refuted", "unproven one": "unproven" }),
  });

  const gate = reviewGate(c.dir(), "6", c.head(), specHash(c.mem.hub, "6"), ["code"]);

  assert.deepEqual(gate.notes?.map((n) => [n.id, n.note]).sort(), [
    ["S1-1", "refuted: the verifier: refuted"],
    ["S1-2", "question, in a lens this tier does not ask for"],
  ]);
});

test("a question with no place, raised again in a later round, is a repeat, not a new finding", (t) => {
  const c = judged(t);
  const nowhere = finding({ quote: undefined, title: "who reads the log?", scenario: "a stranger reads it" });

  c.review("code", [nowhere]);
  c.change();
  c.review("code", [{ ...nowhere, title: "who may read the log?" }]);

  const sealed = c.sealed("review-code.json");

  assert.deepEqual(
    sealed.findings.map((f: { id: string }) => f.id),
    ["C1-1"],
  );
  assert.match(sealed.dropped[0].why, /already raised as C1-1/);

  // The other lens raising it, by its scenario, is a repeat too.
  c.review("security", [{ ...nowhere, title: "the log's readers" }]);
  assert.equal(c.sealed("review-security.json").findings.length, 0);
});

test("a dropped task has an outcome for each finding in its event log", (t) => {
  const c = judged(t);

  c.review("code", [finding(), finding({ severity: "nit", title: "a nit", class: "style", scenario: "n" })]);

  const preview = dropTask(c.repo, "6", "not needed");
  const hash = (preview as { data: { hash: string } }).data.hash;

  dropTask(c.repo, "6", "not needed", hash);

  const outcomes = readEvents(c.dir())
    .filter((e) => e.event === "finding")
    .map((e) => [e.id, e.outcome]);

  assert.deepEqual(outcomes.sort(), [
    ["C1-1", "parked"],
    ["C1-2", "irrelevant"],
  ]);
});
