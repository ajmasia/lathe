import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inboxFile } from "../src/orchestrate-send.ts";
import { reviewAll } from "../src/review-all.ts";
import { reviewGate } from "../src/review-gate.ts";
import { diffOf, runsDir, specHash } from "../src/inspect.ts";
import { call, cycle } from "./harness.ts";
import { git, lth } from "./helpers.ts";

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

/** A task built and judged, ready for its review rounds, with a way to make a new commit. */
function judged(t: T) {
  const c = cycle(t);

  c.built();
  c.judge();

  let n = 0;
  const change = () => c.commit(`n${++n}.txt`, `${n}\n`, `fix(forge): n${n}`);

  return { ...c, change };
}

/** The lenses run blind to each other, as `--all` runs them: the code review is out of sight while security runs. */
const blind = (c: ReturnType<typeof judged>, code: unknown[], security: unknown[]) => () => {
  const a = c.review("code", code);
  const sealed = join(c.dir(), "review-code.json");

  renameSync(sealed, `${sealed}.away`);

  const b = c.review("security", security);

  renameSync(`${sealed}.away`, sealed);

  return [
    { lens: "code" as const, code: a.code, out: JSON.stringify(a) },
    { lens: "security" as const, code: b.code, out: JSON.stringify(b) },
  ];
};

test("after the user chose to deliver, the same blocker in a later round is a note and does not park the task", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);
  c.change();
  c.review("code", [finding({ scenario: "s2", repeats: "C1-1" })]);
  c.change();
  assert.equal(c.review("code").code, 3);
  assert.equal(c.state().state, "blocked", "parked on C1-1");

  const preview = c.move("6", "built", { way: "deliver" });

  c.move("6", "built", { way: "deliver", approve: preview.data.hash });
  c.change();

  const carried = c.review("code");

  assert.equal(carried.code, 0, JSON.stringify(carried.error));
  assert.notEqual(c.state().state, "blocked");

  c.change();

  const raised = c.review("code", [finding({ title: "the world is wrong in a.txt", scenario: "s4", repeats: "C1-1" })]);

  assert.equal(raised.code, 0, "raised again as its repeat, it is still a note");
  assert.notEqual(c.state().state, "blocked");
});

test("an empty diff is refused before the reviewer runs", (t) => {
  const c = judged(t);
  const runs = c.inputs().length;

  // The base already holds the task's commit: nothing is left to review.
  git(c.repo, c.env, "push", "-q", "origin", "HEAD:main");
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(c.repo, c.env, "branch", "-f", "main", "HEAD");

  const r = c.review("code");

  assert.equal(r.code, 3);
  assert.match(r.error ?? "", /diff is empty/);
  assert.equal(c.inputs().length, runs, "the reviewer did not run");
});

test("a diff git cannot give is refused, never given as an empty one", (t) => {
  const c = judged(t);

  assert.throws(() => diffOf(c.repo, "main", "f".repeat(40)), /git could not say where the change starts/);
});

test("a diff over 1 MB reaches the reviewer as the files to read, never as an empty diff, and so does the diff since a lens last looked", (t) => {
  const c = judged(t);

  c.commit("big.txt", "y\n".repeat(700_000), "feat(forge): big");
  c.review("code", [finding()]);

  const whole = c.inputs().at(-1).diff as string;

  assert.match(whole, /too large to include/);
  assert.match(whole, /big\.txt/);

  // Past the third round a lens reads only what changed since it looked: that diff has the same limit.
  c.change();
  c.review("code", [finding({ scenario: "s2", repeats: "C1-1" })]);
  c.change();
  assert.equal(c.review("code").code, 3, "parked");

  const preview = c.move("6", "building", { way: "fix" });

  c.move("6", "building", { way: "fix", approve: preview.data.hash });
  c.commit("big2.txt", "z\n".repeat(700_000), "fix(forge): big2");
  c.move("6", "built");
  c.review("code");

  assert.match(c.inputs().at(-1).diff as string, /too large to include/);
});

test("a lens ending after another lens's later round leaves the task's round at the higher one", (t) => {
  const c = judged(t);

  c.review("code", [], { FAKE_REVIEW_BUMP: join(c.dir(), "state.json") });

  assert.equal(c.state().reviewRound.n, 7, "the other lens's round 7 stands");
});

test("the preview lists a question of a lens the tier does not ask for as a note", (t) => {
  const c = judged(t);

  c.review("code");
  c.review("security", [finding({ kind: "question", severity: "should-fix", title: "is the world the user?" })]);

  const gate = reviewGate(c.dir(), "6", c.head(), specHash(c.mem.hub, "6"), ["code"]);

  assert.deepEqual(
    gate.notes?.map((n) => [n.title, n.note]),
    [["is the world the user?", "question, in a lens this tier does not ask for"]],
  );
});

test("a publication's result or a CI message lets no lens run again on the same commit; the user's answer does", (t) => {
  const c = judged(t);
  const send = (kind: string) =>
    appendFileSync(inboxFile(c.dir()), JSON.stringify({ n: 1, at: new Date().toISOString(), kind, text: "x" }) + "\n");

  c.review("code");
  send("publication");
  send("ci");
  assert.match(c.review("code").error ?? "", /already reviewed/);

  send("answer");
  assert.equal(c.review("code").code, 0);
  assert.equal(c.sealed("review-code.json").seq, 2, "the answer let it run again");
});

test("another lens removing its agent folder while this one runs is no change to the checkout (C2-5)", (t) => {
  const c = judged(t);

  // The other lens's sandbox scratch is there when this one starts, and gone when it ends.
  mkdirSync(join(c.repo, ".claude", ".cc-writes"), { recursive: true });
  writeFileSync(join(c.repo, ".claude", ".cc-writes", "other"), "x\n");

  const r = c.review("code", [], { FAKE_REVIEW_CLEANS: "1" });

  assert.equal(r.code, 0, JSON.stringify(r.error));

  // A file planted outside the scratch is still a write.
  mkdirSync(join(c.repo, ".claude", ".cc-writes"), { recursive: true });
  c.change();

  const planted = c.review("code", [], { FAKE_JUDGE_WRITES: "sandbox-planted" });

  assert.notEqual(planted.code, 0);
});

test("--all refuses a decline for a lens the tier does not run, or of no lens, and --lens with --all", (t) => {
  const c = cycle(t);

  // Tier 1 from the start: only the code lens runs.
  c.config("risk.tier2", "nothing/**");
  c.built();
  c.judge();

  for (const declined of ["S1-1=not reachable", "X1-1=whatever"]) {
    const r = call(() => reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, declined, process.env, () => assert.fail("no lens runs")));

    assert.equal(r.code, 3, declined);
    assert.match(r.error ?? "", /no lens of this tier/);
  }

  const both = lth(c.repo, c.env, "review", "6", "--all", "--lens", "code");

  assert.notEqual(both.code, 0);
  assert.match(both.json.error ?? "", /no --lens with it/);
});

test("after the merge, the answer of --all names only the blockers still open (C2-6)", (t) => {
  const c = judged(t);
  const other = finding({
    title: "a.txt shouts",
    class: "missing-case",
    quote: { path: "a.txt", line: 1, text: "hello" },
    scenario: "it shouts",
  });
  const run = blind(
    c,
    [finding({ class: "wrong-data" }), other],
    [
      finding({ class: "wrong-data", title: "the wrong world is greeted in a.txt", scenario: "a leak" }),
      { ...other, title: "a.txt shouts at the reader", scenario: "it shouts too" },
      finding({ class: "injection", title: "a.txt runs what it reads", scenario: "a shell runs it" }),
    ],
  );

  const all = call(() => reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, undefined, process.env, run));

  assert.deepEqual(all.data.merged, ["S1-1", "S1-2"]);
  assert.match(all.error ?? "", /1 security blockers to fix \(round 1 of 3\): S1-3 a\.txt runs what it reads/);
  assert.doesNotMatch(all.error ?? "", /S1-1|S1-2/);
});

test("scratch that appears while another run is live in the checkout is that run's; with none, it is this run's change", (t) => {
  const c = judged(t);

  // The other lens's agent folder is there when this one starts.
  mkdirSync(join(c.repo, ".claude", ".cc-writes"), { recursive: true });

  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const mark = join(runsDir(c.repo), `${other.pid}-other`);

  t.after(() => {
    other.kill();
    rmSync(mark, { force: true });
  });
  mkdirSync(runsDir(c.repo), { recursive: true });
  writeFileSync(mark, String(other.pid));

  assert.equal(c.review("code", [], { FAKE_JUDGE_WRITES: "sandbox" }).code, 0, "the other run's scratch");

  other.kill();
  rmSync(mark, { force: true });
  rmSync(join(c.repo, ".claude", ".cc-writes", "x"));
  c.change();

  assert.notEqual(c.review("code", [], { FAKE_JUDGE_WRITES: "sandbox" }).code, 0, "no other run: this run's scratch left behind");
});
