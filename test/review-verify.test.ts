import { test } from "node:test";
import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDeclined } from "../src/review.ts";
import { reviewAll, runLenses } from "../src/review-all.ts";
import { call, cycle } from "./harness.ts";
import { git, tempDir } from "./helpers.ts";

type T = Parameters<typeof cycle>[0];

/** A finding on a.txt's first line, as the stand-in reviewer gives it; `extra` changes any field. */
const finding = (extra: Record<string, unknown> = {}) => ({
  title: "a.txt greets the wrong world",
  severity: "blocker",
  kind: "technical",
  class: "wrong-data",
  quote: { path: "a.txt", line: 1, text: "hello world" },
  confirm: "read a.txt",
  scenario: "a reader expects a greeting to the user",
  ...extra,
});

/** A task built and judged, its base holding old.txt, ready for review. */
function judged(t: T) {
  const c = cycle(t);

  c.commit("old.txt", "older code\n", "feat(forge): old");
  git(c.repo, c.env, "push", "-q", "origin", "main");
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "HEAD");
  c.built();
  c.judge();

  return c;
}

test("the lenses run at once, each in its own lth", (t) => {
  const dir = tempDir(t);
  const bin = join(dir, "lth.js");

  // A stand-in lth that says when it started and ended, a while apart.
  writeFileSync(
    bin,
    `const start = Date.now(); setTimeout(() => process.stdout.write(JSON.stringify({ ok: true, code: 0, data: { lens: process.argv[5], start, end: Date.now() } })), 600);`,
  );

  const runs = runLenses("6", dir, [{ lens: "code" }, { lens: "security" }], process.env, bin).map((r) => JSON.parse(r.out).data);

  assert.deepEqual(
    runs.map((r: { lens: string }) => r.lens),
    ["code", "security"],
  );
  assert.ok(runs[0].start < runs[1].end && runs[1].start < runs[0].end, "both ran at the same time");
});

test("lth review --all runs the tier's lenses on one commit, in one round, each with its own declines", (t) => {
  const c = judged(t);
  const asked: { lens: string; declined?: string }[] = [];
  const run = (_issue: string, _cwd: string, runs: { lens: "code" | "security"; declined?: string }[]) =>
    runs.map(({ lens, declined }) => {
      asked.push({ lens, ...(declined ? { declined } : {}) });

      return { lens, code: 0, out: JSON.stringify(c.review(lens, [], {}, parseDeclined(declined))) };
    });

  const all = call(() => reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, undefined, process.env, run));

  assert.equal(all.code, 0, JSON.stringify(all));
  assert.deepEqual(asked, [{ lens: "code" }, { lens: "security" }]);
  assert.equal(c.state().reviewRound.n, 1, "one round covers both");

  assert.equal(
    call(() => reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, undefined, process.env, run)).data.ran.length,
    0,
    "nothing left to run",
  );
});

test("a lens run alone after the other links its blocker of the same defect, and merges its note of it (ADR 0027)", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);
  c.review("security", [
    finding({ title: "the wrong world is greeted in a.txt", scenario: "a leak of the greeting" }),
    finding({ title: "the wrong world is greeted in a.txt", scenario: "a leak of the greeting", severity: "should-fix" }),
  ]);

  const security = c.sealed("review-security.json");

  assert.deepEqual(
    security.findings.map((f: { id: string; linked?: string[] }) => [f.id, f.linked]),
    [["S1-1", ["C1-1"]]],
    "the blocker stays, linked",
  );
  assert.match(security.dropped[0].why, /the same defect as C1-1/, "the note goes into it");
});

test("a blocker with no place in the code, or no scenario, is a question", (t) => {
  const c = judged(t);

  assert.equal(c.review("code", [finding({ quote: undefined, title: "somewhere" }), finding({ scenario: "" })]).code, 0);
  assert.deepEqual(
    c.sealed("review-code.json").findings.map((f: { kind: string }) => f.kind),
    ["question", "question"],
  );
});

test("a finding on lines the change does not add is a note, never a blocker", (t) => {
  const c = judged(t);
  const ran = c.review("code", [finding({ quote: { path: "old.txt", line: 1, text: "older code" }, title: "old code is wrong" })]);

  assert.equal(ran.code, 0, JSON.stringify(ran));
  assert.equal(c.sealed("review-code.json").findings[0].older, true);
});

test("each blocker is verified apart: a confirmed one blocks, a refuted one is listed with its reason, an unproven one is a question", (t) => {
  const c = judged(t);
  const verdicts = { "a.txt greets the wrong world": "confirmed", "refuted one": "refuted", "unproven one": "unproven" };
  const ran = c.review(
    "code",
    [
      finding(),
      finding({ title: "refuted one", class: "race", scenario: "r" }),
      finding({ title: "unproven one", class: "leak", scenario: "u" }),
    ],
    { FAKE_VERIFY: JSON.stringify(verdicts) },
  );

  assert.equal(ran.code, 3);

  const sealed = c.sealed("review-code.json");

  assert.deepEqual(
    sealed.findings.map((f: { title: string; kind: string; verified: string }) => [f.title, f.kind, f.verified]),
    [
      ["a.txt greets the wrong world", "technical", "the verifier: confirmed"],
      ["unproven one", "question", "unproven: the verifier: unproven"],
    ],
  );
  assert.deepEqual(
    sealed.refuted.map((f: { title: string; why: string }) => [f.title, f.why]),
    [["refuted one", "the verifier: refuted"]],
  );
  assert.equal(c.inputs().filter((i: { kind: string }) => i.kind === "verify").length, 3, "one verifier per blocker");
});

test("a verifier that cannot answer fails the review: nothing passes unverified", (t) => {
  const c = judged(t);
  const ran = c.review("code", [finding()], { FAKE_VERIFY: JSON.stringify({ "a.txt greets the wrong world": "fail" }) });

  assert.equal(ran.code, 3);
  assert.match(ran.error ?? "", /could not verify/);
});

test("with --all the lenses run blind to each other, and their blockers of one defect are linked once both are sealed (C1-1)", (t) => {
  const c = judged(t);

  // Each lens blind to the other, as two lths run at once: the code review is out of sight while security runs.
  const run = () => {
    const code = c.review("code", [finding()]);
    const sealed = join(c.dir(), "review-code.json");

    renameSync(sealed, `${sealed}.away`);

    const security = c.review("security", [finding({ title: "the wrong world is greeted in a.txt", scenario: "a leak" })]);

    renameSync(`${sealed}.away`, sealed);

    return [
      { lens: "code" as const, code: code.code, out: JSON.stringify(code) },
      { lens: "security" as const, code: security.code, out: JSON.stringify(security) },
    ];
  };

  const all = call(() => reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, undefined, process.env, run));

  assert.equal(all.data.merged, undefined);
  assert.deepEqual(all.data.linked, ["C1-1 with S1-1"]);
  assert.deepEqual(c.sealed("review-security.json").findings[0].linked, ["C1-1"]);
  assert.deepEqual(c.sealed("review-code.json").findings[0].linked, ["S1-1"]);
  assert.match(all.error ?? "", /code blockers.*security blockers.*the same defect, raised by both lenses: C1-1 with S1-1$/);
});

test("a blocker whose quote gives no usable place is a question (C1-2)", (t) => {
  const c = judged(t);

  c.review("code", [finding({ quote: { path: "", line: 0, text: "" } })]);
  assert.equal(c.sealed("review-code.json").findings[0].kind, "question");
});

test("a quote a few lines off, or a checkout whose diffs have no prefix, still counts as the change's own (S1-1, S1-2)", (t) => {
  const c = judged(t);

  git(c.repo, c.env, "config", "diff.noprefix", "true");
  c.commit("old.txt", "older code\nnew code\n", "feat(forge): new code");

  assert.equal(c.review("code", [finding({ quote: { path: "old.txt", line: 1, text: "new code" }, title: "new code is wrong" })]).code, 3);
  assert.equal(c.sealed("review-code.json").findings[0].older, undefined);
});

test("two notes older than the change are one finding, and nothing merges with a review of another commit (S1-3)", (t) => {
  const c = judged(t);

  c.review("code", [
    finding({ quote: { path: "old.txt", line: 1, text: "older code" }, title: "old code is wrong", class: "stale-state" }),
  ]);
  assert.equal(
    c.review("security", [
      finding({ quote: { path: "old.txt", line: 1, text: "older code" }, title: "old code is wrong", class: "stale-state" }),
    ]).code,
    0,
  );
  // Older than the change, both are notes: one finding, the code lens's (ADR 0027).
  assert.equal(c.sealed("review-security.json").findings.length, 0);

  c.review("code", [finding()]);
  c.commit("n1.txt", "1\n", "fix(forge): n1");
  assert.equal(
    c.review("security", [finding({ title: "the wrong world is greeted in a.txt", scenario: "a leak" })]).code,
    3,
    "code's review of another commit merges nothing",
  );
});

test("a file whose name holds a space, and a quote of part of a line a few lines off, are the change's own (C2-1, S2-1)", (t) => {
  const c = judged(t);

  c.commit("a b.txt", "first\nlet x = compute(1);\n", "feat(forge): a b");

  assert.equal(
    c.review("code", [finding({ quote: { path: "a b.txt", line: 1, text: "compute(1)" }, title: "computes the wrong thing" })]).code,
    3,
  );
  assert.equal(c.sealed("review-code.json").findings[0].older, undefined);
});

test("with --all the same defect is one finding whichever lens rates it more severe: the more severe is kept (C2-2)", (t) => {
  const c = judged(t);

  const run = () => {
    const code = c.review("code", [finding({ severity: "should-fix" })]);
    const sealed = join(c.dir(), "review-code.json");

    renameSync(sealed, `${sealed}.away`);

    const security = c.review("security", [finding({ title: "the wrong world is greeted in a.txt", scenario: "a leak" })]);

    renameSync(`${sealed}.away`, sealed);

    return [
      { lens: "code" as const, code: code.code, out: JSON.stringify(code) },
      { lens: "security" as const, code: security.code, out: JSON.stringify(security) },
    ];
  };

  const all = call(() => reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, undefined, process.env, run));

  assert.deepEqual(all.data.merged, ["C1-1"]);
  assert.deepEqual(c.sealed("review-code.json").findings, []);
  assert.equal(c.sealed("review-security.json").findings[0].severity, "blocker");
});

test("with --all a confirmed blocker is never merged away into the other lens's note older than the change (S3-1)", (t) => {
  const c = judged(t);

  c.commit("old.txt", "older code\nnew code\n", "feat(forge): new code");

  const run = () => {
    const code = c.review("code", [
      finding({ quote: { path: "old.txt", line: 1, text: "older code" }, title: "old code is wrong", class: "stale-state" }),
    ]);
    const sealed = join(c.dir(), "review-code.json");

    renameSync(sealed, `${sealed}.away`);

    const security = c.review("security", [
      finding({ quote: { path: "old.txt", line: 2, text: "new code" }, title: "new code is wrong", class: "stale-state" }),
    ]);

    renameSync(`${sealed}.away`, sealed);

    return [
      { lens: "code" as const, code: code.code, out: JSON.stringify(code) },
      { lens: "security" as const, code: security.code, out: JSON.stringify(security) },
    ];
  };

  const all = call(() => reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, undefined, process.env, run));

  assert.equal(c.sealed("review-security.json").findings.length, 1, "the blocker was kept");
  assert.match(all.error ?? "", /security blockers/);
});

test("an added line that reads like a file's header leaves the file's later lines the change's own (S1-2)", (t) => {
  const c = judged(t);

  c.commit("old.txt", "++ x\nolder code\nnew code\n", "feat(forge): new code");

  assert.equal(c.review("code", [finding({ quote: { path: "old.txt", line: 3, text: "new code" }, title: "new code is wrong" })]).code, 3);
  assert.equal(c.sealed("review-code.json").findings[0].older, undefined);
});
