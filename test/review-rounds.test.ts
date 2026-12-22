import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { inboxFile } from "../src/orchestrate-send.ts";
import { reviewPlan } from "../src/review.ts";
import { dropTask } from "../src/work.ts";
import { call, cycle } from "./harness.ts";
import { git } from "./helpers.ts";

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

/** A task built and judged, ready for its review rounds. */
function judged(t: T) {
  const c = cycle(t);

  c.built();
  c.judge();

  /** A new commit, so the next round has something new to look at. */
  let n = 0;
  const change = () => c.commit(`n${++n}.txt`, `${n}\n`, `fix(forge): n${n}`);

  /** Three rounds, each on a new commit, the blocker still open: the task is parked. */
  const park = () => {
    c.review("code", [finding()]);
    change();
    c.review("code", [finding({ scenario: "s2", repeats: "C1-1" })]);
    change();

    return c.review("code");
  };

  return { ...c, change, park };
}

test("the lenses of one commit share a round; a task has three in all, and a clean round resets nothing", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);
  c.review("security");

  assert.equal(c.state().reviewRound.n, 1, "both lenses on one commit are one round");

  c.change();
  assert.equal(c.review("code", [], {}, { "C1-1": "the greeting is right" }).code, 0, "a clean round");
  assert.equal(c.state().reviewRound.n, 2, "a clean round does not start the count again");

  c.change();
  c.review("code", [finding({ title: "another", scenario: "other", quote: { path: "n2.txt", line: 1, text: "2" } })]);

  assert.equal(c.state().reviewRound.n, 3);
  assert.equal(c.state().state, "blocked", "a blocker open at the third round parks the task");
});

test("a should-fix, a nit and a question need no fix: the review passes and the preview lists them as notes", (t) => {
  const c = judged(t);

  const r = c.review("code", [
    finding({ severity: "should-fix", title: "narrow" }),
    finding({ severity: "nit", title: "taste", scenario: "taste" }),
    finding({ kind: "question", title: "is the world right?", scenario: "asked" }),
  ]);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(c.state().state, "built");

  c.review("security");
  c.push();

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));

  const notes = preview.data.decisions.filter((d: { note?: string }) => d.note);

  assert.deepEqual(notes.map((d: { title: string }) => d.title).sort(), ["is the world right?", "narrow", "taste"]);
});

test("a parked task offers three ways on, and refuses an unblock that names none", (t) => {
  const c = judged(t);
  const parked = c.park();

  assert.equal(parked.code, 3);
  assert.equal(c.state().state, "blocked");
  assert.match(parked.error ?? "", /parked/);
  assert.match(parked.hint ?? "", /--way deliver/);
  assert.match(parked.hint ?? "", /--way fix/);
  assert.match(parked.hint ?? "", /lth work drop/);

  const bare = c.move("6", "built");

  assert.equal(bare.code, 3);
  assert.equal(c.state().state, "blocked", "no way named: nothing moves");
  assert.match(bare.hint ?? "", /--way/);
});

test("delivering a parked task takes its blocker to the preview as a note, after the user's OK", (t) => {
  const c = judged(t);

  c.park();

  const preview = c.move("6", "built", { way: "deliver" });

  assert.equal(preview.code, 3);
  assert.ok(preview.data.hash);
  assert.equal(c.state().state, "blocked", "nothing moves before the OK");

  const moved = c.move("6", "built", { way: "deliver", approve: preview.data.hash });

  assert.equal(moved.code, 0, JSON.stringify(moved));
  assert.equal(c.state().state, "built");
  assert.equal(c.state().reviewRound.n, 3, "the count is kept");

  c.review("security");
  c.judge();
  c.push();

  const pr = c.pr();

  assert.equal(pr.code, 3, JSON.stringify(pr));
  assert.ok(
    pr.data.decisions.some((d: { title: string; note?: string }) => d.title === "a.txt greets the wrong world" && d.note),
    "the blocker the user chose to deliver is a note",
  );
});

test("one focused fix: its round reads only the fix's diff, and a blocker left parks the task again with no fix offered", (t) => {
  const c = judged(t);

  c.park();

  const preview = c.move("6", "building", { way: "fix" });

  c.move("6", "building", { way: "fix", approve: preview.data.hash });
  assert.equal(c.state().state, "building");

  c.commit("fix.txt", "the fix\n", "fix(forge): the fix");
  c.move("6", "built");

  const again = c.review("code");
  const shown = c.inputs().at(-1).diff as string;

  assert.match(shown, /fix\.txt/, "the fix is shown");
  assert.doesNotMatch(shown, /n1\.txt/, "what earlier rounds saw is not shown again");
  assert.equal(again.code, 3);
  assert.equal(c.state().state, "blocked");
  assert.doesNotMatch(again.hint ?? "", /--way fix/, "one focused fix only");
  assert.equal(c.move("6", "building", { way: "fix" }).code, 3, "a second fix is refused");
});

test("a parked task can be dropped", (t) => {
  const c = judged(t);

  c.park();

  const preview = call(() => dropTask(c.repo, "6", "the review would not converge"));
  const dropped = call(() => dropTask(c.repo, "6", "the review would not converge", preview.data.hash));

  assert.equal(dropped.code, 0, JSON.stringify(dropped));
  assert.equal(c.state().state, "done");
});

test("a lens is not run again on a commit it reviewed, unless a decline or an answer came since", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);

  const again = c.review("code");

  assert.equal(again.code, 3);
  assert.match(again.error ?? "", /already reviewed/);
  assert.equal(c.sealed("review-code.json").seq, 1, "nothing ran");

  assert.equal(c.review("code", [], {}, { "C1-1": "the greeting is right" }).code, 0, "a decline is something new");

  c.review("security");
  appendFileSync(inboxFile(c.dir()), JSON.stringify({ n: 1, at: new Date().toISOString(), kind: "answer", text: "yes" }) + "\n");

  c.review("security");
  assert.equal(c.sealed("review-security.json").seq, 2, "an answer is something new");
});

test("a lens with only notes has passed in the review's plan (C1-1)", (t) => {
  const c = judged(t);

  c.review("code", [finding({ severity: "should-fix" })]);

  const plan = call(() => reviewPlan(c.mem.hub, "6", c.repo, c.mem.hub));
  const code = plan.data.reviews.find((r: { lens: string }) => r.lens === "code");

  assert.match(code.review, /^passed/);
});

test("in the focused fix, each lens reads what changed since it last looked, so no commit goes unseen (C1-2, S1-1)", (t) => {
  const c = judged(t);

  c.review("security");
  c.park();

  const preview = c.move("6", "building", { way: "fix" });

  c.move("6", "building", { way: "fix", approve: preview.data.hash });
  c.commit("fix.txt", "the fix\n", "fix(forge): the fix");
  c.move("6", "built");

  const open = c.sealed("review-code.json").findings.map((f: { id: string }) => f.id) as string[];

  c.review("code", [], {}, Object.fromEntries(open.map((id) => [id, "fix.txt fixes it"])));

  const code = c.inputs().at(-1).diff as string;

  const ran = c.review("security");

  assert.ok(ran.code === 0 || ran.code === 3, JSON.stringify(ran));

  const security = c.inputs().at(-1).diff as string;

  assert.equal(c.inputs().at(-1).lens, "security", JSON.stringify(ran));

  assert.doesNotMatch(code, /n1\.txt/, "code saw n1 in its earlier rounds");
  assert.match(security, /n1\.txt/, "security never saw n1: it reads it now");
  assert.match(security, /fix\.txt/);
});

test("a finding with no severity, or one lathe does not know, blocks (S1-2)", (t) => {
  const c = judged(t);

  assert.equal(c.review("code", [finding({ severity: undefined })]).code, 3);
  assert.match(c.review("security", [finding({ severity: "critical", title: "other", scenario: "other" })]).error ?? "", /blockers to fix/);
});

test("delivering a parked task covers the blockers it was parked on, not one found later (S1-3)", (t) => {
  const c = judged(t);

  c.park();

  const preview = c.move("6", "built", { way: "deliver" });

  c.move("6", "built", { way: "deliver", approve: preview.data.hash });
  c.review("security", [finding({ title: "a new leak", scenario: "found later", quote: { path: "n2.txt", line: 1, text: "2" } })]);

  assert.equal(c.state().state, "blocked", "a blocker found after the deliver parks the task again");
});

test("a blocker the user chose to deliver is not to fix in the review's plan (C1-1)", (t) => {
  const c = judged(t);

  c.park();

  const preview = c.move("6", "built", { way: "deliver" });

  c.move("6", "built", { way: "deliver", approve: preview.data.hash });

  const plan = call(() => reviewPlan(c.mem.hub, "6", c.repo, c.mem.hub));

  assert.match(plan.data.reviews.find((r: { lens: string }) => r.lens === "code").review, /^passed/);
});

test("past the third round, a round only checks the commits since each lens last looked", (t) => {
  const c = judged(t);

  for (let i = 0; i < 3; i++) {
    c.review("code");
    c.change();
  }

  c.commit("late.txt", "a CI fix\n", "fix(forge): a CI fix");
  c.review("code");

  const shown = c.inputs().at(-1).diff as string;

  assert.equal(c.state().reviewRound.n, 4);
  assert.match(shown, /late\.txt/);
  assert.match(shown, /n3\.txt/, "committed after the lens's third look");
  assert.doesNotMatch(shown, /n1\.txt/, "seen in an earlier round");
});

test("past the third round, a rewritten history or a merge shows the lens the whole change, never the base's commits as new (C5-1)", (t) => {
  const c = judged(t);

  for (let i = 0; i < 3; i++) {
    c.review("code");
    c.change();
  }

  // n2, which the lens last looked at, squashed with n3: no longer in the history.
  git(c.repo, c.env, "reset", "-q", "--soft", "HEAD~2");
  git(c.repo, c.env, "commit", "-q", "-m", "fix(forge): n2 and n3");
  c.review("code");
  assert.match(c.inputs().at(-1).diff as string, /n1\.txt/, "after a rewrite: the whole change");

  git(c.repo, c.env, "switch", "-q", "-c", "side", "HEAD~1");
  c.commit("side.txt", "side\n", "feat(forge): side");
  git(c.repo, c.env, "switch", "-q", "-");
  git(c.repo, c.env, "merge", "-q", "--no-ff", "-m", "merge side", "side");
  c.review("code");
  assert.match(c.inputs().at(-1).diff as string, /n1\.txt/, "after a merge: the whole change");
});
