import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inboxFile } from "../src/orchestrate-send.ts";
import { reviewAll } from "../src/review-all.ts";
import { reviewGate } from "../src/review-gate.ts";
import { stillBlocks } from "../src/review-rounds.ts";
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
  const same = (extra: Record<string, unknown> = {}) => finding({ class: "wrong-data", ...extra });

  c.review("code", [same()]);
  c.change();
  c.review("code", [same({ scenario: "s2", repeats: "C1-1" })]);
  c.change();
  assert.equal(c.review("code").code, 3);
  assert.equal(c.state().state, "blocked", "parked on C1-1");

  const preview = c.move("6", "built", { way: "deliver" });

  c.move("6", "built", { way: "deliver", approve: preview.data.hash });
  c.change();

  const carried = c.review("code");

  assert.equal(carried.code, 0, JSON.stringify(carried.error));
  assert.notEqual(c.state().state, "blocked");

  // Raised again, lth marks it as the delivered one's repeat: still a note.
  c.change();
  assert.equal(c.review("code", [same({ scenario: "s5" })]).code, 0, "its repeat is a note");
  assert.notEqual(c.state().state, "blocked");
});

test("a blocker is a delivered one's repeat only by lth's own mark, never by the id the reviewer names (S1-2)", () => {
  const delivered = new Set(["C1-1"]);
  const blocker = { id: "C6-1", kind: "technical", severity: "blocker" };

  assert.equal(stillBlocks({ ...blocker, repeats: "C1-1" } as Parameters<typeof stillBlocks>[0], delivered), true);
  assert.equal(stillBlocks({ ...blocker, repeat: "C1-1" }, delivered), false);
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

  const gate = reviewGate(c.dir(), "6", c.head(), specHash(c.mem.hub, c.dir(), "6"), ["code"]);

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

  // An agent folder the repo ignores, listed whole, removed by the other lens: still no change (S1-1).
  c.commit(".gitignore", ".claude/\n", "chore: ignore the agent folder");
  mkdirSync(join(c.repo, ".claude", ".cc-writes"), { recursive: true });
  writeFileSync(join(c.repo, ".claude", ".cc-writes", "other"), "x\n");

  const ignored = c.review("code", [], { FAKE_REVIEW_CLEANS: "1" });

  assert.equal(ignored.code, 0, JSON.stringify(ignored.error));
  rmSync(join(c.repo, ".gitignore"));
  git(c.repo, c.env, "commit", "-qam", "chore: no ignore");

  // An agent folder in a folder below the top, removed by the other lens: no change either.
  mkdirSync(join(c.repo, "pkg", ".claude", ".cc-writes"), { recursive: true });
  writeFileSync(join(c.repo, "pkg", ".claude", ".cc-writes", "other"), "x\n");
  c.change();

  const nested = c.review("code", [], { FAKE_REVIEW_CLEANS: "pkg/.claude" });

  assert.equal(nested.code, 0, JSON.stringify(nested.error));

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

  // An id the lens's last round does not have is refused before any lens runs: a typo costs no round (C1-5).
  c.review("code");

  const typo = call(() => reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, "C1-9=why", process.env, () => assert.fail("no lens runs")));

  assert.equal(typo.code, 3);

  const both = lth(c.repo, c.env, "review", "6", "--all", "--lens", "code");

  assert.notEqual(both.code, 0);
  assert.match(both.json.error ?? "", /no --lens with it/);
});

test("after the merge, the answer of --all names every blocker, the same defect of both lenses linked (C2-6, ADR 0027)", (t) => {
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

  assert.equal(all.data.merged, undefined);
  assert.deepEqual(all.data.linked, ["C1-1 with S1-1", "C1-2 with S1-2"]);
  assert.match(all.error ?? "", /3 security blockers to fix \(round 1 of 3\): S1-1 .*S1-2 .*S1-3 a\.txt runs what it reads/);
  assert.match(all.error ?? "", /the same defect, raised by both lenses: C1-1 with S1-1, C1-2 with S1-2$/);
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

test("in the third round, a lens that parked the task and the other's blocker linked to its own are both named (C1-1, ADR 0027)", (t) => {
  const c = judged(t);

  c.review("code", [finding({ class: "wrong-data" })]);
  c.change();
  c.review("code", [finding({ class: "wrong-data", scenario: "s2", repeats: "C1-1" })]);
  c.change();

  // Both lenses start before either parks the task, as at once: security runs on the task as it was.
  const state = join(c.dir(), "state.json");

  const run = () => {
    const was = readFileSync(state, "utf8");
    const code = c.review("code");
    const sealed = join(c.dir(), "review-code.json");
    const parked = readFileSync(state, "utf8");

    renameSync(sealed, `${sealed}.away`);
    writeFileSync(state, was);

    const security = c.review("security", [
      finding({ class: "wrong-data", title: "the wrong world is greeted in a.txt", scenario: "a leak" }),
    ]);

    renameSync(`${sealed}.away`, sealed);
    writeFileSync(state, parked);

    return [
      { lens: "code" as const, code: code.code, out: JSON.stringify(code) },
      { lens: "security" as const, code: security.code, out: JSON.stringify(security) },
    ];
  };

  const all = call(() => reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, undefined, process.env, run));

  assert.equal(all.data.merged, undefined);
  assert.match(all.error ?? "", /after 3 rounds, the blockers C1-1, C2-1 are still open/);
  assert.match(all.error ?? "", /the blockers S1-1 are still open/);
  assert.match(all.error ?? "", /the same defect, raised by both lenses: .*with S1-1/);
});
