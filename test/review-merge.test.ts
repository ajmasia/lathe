import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { linkedPairs, mergeLenses, reviewAll } from "../src/review-all.ts";
import { call, cycle } from "./harness.ts";
import { git, tempDir } from "./helpers.ts";
import { quoteProblem } from "../src/inspect.ts";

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

/** A task built and judged, ready for review; `change` makes a new commit. */
function judged(t: T) {
  const c = cycle(t);

  c.built();
  c.judge();

  let n = 0;
  const change = () => c.commit(`n${++n}.txt`, `${n}\n`, `fix(forge): n${n}`);

  return { ...c, change };
}

/**
 * Both lenses as `--all` runs them, each blind to the other and both started before either parks the task: the code
 * review is out of sight, and the task as it was, while security runs.
 */
const atOnce = (c: ReturnType<typeof judged>, code: unknown[], security: unknown[]) => () => {
  const state = join(c.dir(), "state.json");
  const was = readFileSync(state, "utf8");
  const a = c.review("code", code);
  const sealed = join(c.dir(), "review-code.json");
  const after = readFileSync(state, "utf8");

  renameSync(sealed, `${sealed}.away`);
  writeFileSync(state, was);

  const b = c.review("security", security);

  renameSync(`${sealed}.away`, sealed);

  if (JSON.parse(after).state === "blocked") writeFileSync(state, after);

  return [
    { lens: "code" as const, code: a.code, out: JSON.stringify(a) },
    { lens: "security" as const, code: b.code, out: JSON.stringify(b) },
  ];
};

const all = (c: ReturnType<typeof judged>, run: ReturnType<typeof atOnce>) =>
  call(() => reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, undefined, process.env, run));

test("two findings of the same class within five lines, with different titles and scenarios, are both kept", (t) => {
  const c = judged(t);
  const r = all(c, atOnce(c, [finding()], [finding({ title: "the world leaks secrets", scenario: "a stranger reads the log" })]));

  assert.equal(r.data.merged, undefined);
  assert.equal(c.sealed("review-security.json").findings.length, 1);
});

test("a blocker is linked to its duplicate whatever order the other lens's findings come in, and a note of it goes (C4-1)", (t) => {
  const dir = tempDir(t);
  const sealed = (lens: string, findings: unknown[]) =>
    writeFileSync(
      join(dir, `review-${lens}.json`),
      JSON.stringify({ lens, head: "h", round: 1, seq: 1, at: "", spec: "", findings, dropped: [], earlier: [] }),
    );
  const note = { ...finding({ severity: "should-fix", title: "a.txt greets the world badly" }), id: "C1-1", older: true };

  // A note older than the change listed first, before the blocker of the same defect.
  sealed("code", [note, { ...finding(), id: "C1-2" }]);
  sealed("security", [{ ...finding({ title: "the wrong world is greeted in a.txt" }), id: "S1-1" }]);

  assert.deepEqual(mergeLenses(dir, "h"), ["C1-1"]);
  assert.deepEqual(linkedPairs(dir, "h"), ["C1-2 with S1-1"]);
});

test("a new blocker is linked to the other lens's carried blocker of the same defect, and both stay open (C3-3, ADR 0027)", (t) => {
  const c = judged(t);

  c.review("security", [finding({ title: "the wrong world is greeted in a.txt" })]);
  c.change();

  const r = all(c, atOnce(c, [finding()], []));

  assert.equal(r.data.merged, undefined);
  assert.deepEqual(r.data.linked, ["C1-1 with S1-1"]);
  assert.match(r.error ?? "", /code blockers to fix.*security blockers to fix/);
});

test("a new blocker and the other lens's carried note of the same defect are one finding: the blocker, the note settled", (t) => {
  const c = judged(t);

  c.review("security", [finding({ severity: "should-fix", title: "the wrong world is greeted in a.txt" })]);
  c.change();

  const r = all(c, atOnce(c, [finding()], []));

  assert.deepEqual(r.data.merged, ["S1-1"], "as for the same pair raised this round");
  assert.match(r.error ?? "", /code blockers to fix/);
  assert.match(c.sealed("review-security.json").earlier[0].status, /^merged: the same defect as C1-1/);

  // Settled, it is not carried into the next round.
  c.change();
  c.review("security");
  assert.equal(c.sealed("review-security.json").findings.length, 0);
});

test("a quote that differs from the file only in spaces or line breaks counts as on the lines the change adds", (t) => {
  const c = judged(t);

  c.commit("calc.ts", "let total =\n  compute(1,   2);\n", "feat(forge): calc");
  c.review("code", [
    finding({ title: "computes the wrong total", quote: { path: "calc.ts", line: 3, text: "let total = compute(1, 2);" } }),
  ]);

  assert.equal(c.sealed("review-code.json").findings[0].older, undefined);
});

test("--all takes no blocker away: every answer, in `ran` and outside it, names each one (ADR 0027)", (t) => {
  const c = judged(t);
  const other = finding({
    title: "a.txt shouts",
    class: "missing-case",
    quote: { path: "a.txt", line: 1, text: "hello" },
    scenario: "it shouts",
  });
  const r = all(
    c,
    atOnce(
      c,
      [finding(), other],
      [
        finding({ title: "the wrong world is greeted in a.txt" }),
        { ...other, title: "a.txt shouts at the reader" },
        finding({ class: "injection", title: "a.txt runs what it reads", scenario: "a shell runs it" }),
      ],
    ),
  );

  assert.equal(r.data.merged, undefined);

  const said = JSON.stringify([
    r.error,
    r.data.ran.map((x: { error?: string; data?: { findings?: { id: string }[] } }) => [x.error, x.data?.findings?.map((f) => f.id)]),
  ]);

  for (const id of ["C1-1", "C1-2", "S1-1", "S1-2", "S1-3"]) assert.match(said, new RegExp(id));
});

test("a whitespace-free quote counts only the lines it starts on and spans, however many (C1-2, S1-2)", (t) => {
  const c = judged(t);
  const call7 = ["run(", "  a,", "  b,", "  c,", "  d,", "  e,", ");"];

  // Old lines on the base: the change adds only the call's last line, and a line above old code.
  c.commit("call.ts", [...call7.slice(0, 6), "", "old()", ""].join("\n"), "feat(forge): base");
  git(c.repo, c.env, "push", "-q", "origin", "HEAD:main");
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "HEAD");
  c.commit("call.ts", [...call7, "added()", "", "old()", ""].join("\n"), "feat(forge): the call ends");

  c.review("code", [finding({ title: "the call runs input", quote: { path: "call.ts", line: 4, text: "run( a, b, c, d, e, );" } })]);
  assert.equal(c.sealed("review-code.json").findings[0].older, undefined, "it spans the added last line");

  c.change();
  c.review("code", [finding({ title: "old runs input", scenario: "old", quote: { path: "call.ts", line: 10, text: "old()" } })]);
  assert.equal(
    c.sealed("review-code.json").findings.find((f: { title: string }) => f.title === "old runs input").older,
    true,
    "an added line above old code is not part of its quote",
  );
});

test("a blank line the change adds just above old code is not part of a quote of it (C2-1)", (t) => {
  const c = judged(t);

  c.commit("old.ts", "old()\n", "feat(forge): base");
  git(c.repo, c.env, "push", "-q", "origin", "HEAD:main");
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "HEAD");
  c.commit("old.ts", "added()\n\nold()\n", "feat(forge): added above");
  c.review("code", [finding({ title: "old runs input", quote: { path: "old.ts", line: 3, text: "old()" } })]);

  assert.equal(c.sealed("review-code.json").findings[0].older, true);
});

test("two blockers of one class on two lines, with titles sharing most words but other scenarios, are both kept (C3-1)", (t) => {
  const c = judged(t);

  c.commit("q.ts", "query(name)\nquery(email)\n", "feat(forge): queries");

  const name = finding({
    class: "injection",
    title: "the user name is not escaped before the query",
    scenario: "a name with a quote breaks the query",
    quote: { path: "q.ts", line: 1, text: "query(name)" },
  });
  const email = finding({
    class: "injection",
    title: "the user email is not escaped before the query",
    scenario: "an email with a quote breaks the query",
    quote: { path: "q.ts", line: 2, text: "query(email)" },
  });
  const r = all(c, atOnce(c, [name], [email]));

  assert.equal(r.data.merged, undefined);
});

test("a decision the merge took away is not named as waiting for the user (C3-2)", (t) => {
  const c = judged(t);
  const decision = finding({ kind: "decision", title: "who may read it", scenario: "a stranger" });
  const r = all(c, atOnce(c, [decision], [{ ...decision, title: "who may read a.txt" }]));

  assert.deepEqual(r.data.merged, ["S1-1"]);
  assert.doesNotMatch(JSON.stringify(r), /S1-1 wait/);
});

test("a note settled as merged holds back no different blocker its lens raises later on the same line (C5-1)", (t) => {
  const c = judged(t);

  c.review("security", [finding({ severity: "should-fix", title: "the wrong world is greeted in a.txt" })]);
  c.change();
  all(c, atOnce(c, [finding()], []));
  c.change();

  const r = c.review("security", [finding({ class: "injection", title: "a.txt runs what it reads", scenario: "a shell runs it" })]);

  assert.equal(r.code, 3, JSON.stringify(c.sealed("review-security.json").dropped));
  assert.ok(c.sealed("review-security.json").findings.some((f: { title: string }) => f.title === "a.txt runs what it reads"));
});

test("two carried blockers of one defect, raised apart on different commits, are linked (ADR 0027)", (t) => {
  const c = judged(t);

  c.review("code", [finding()]);
  c.change();
  c.review("security", [finding({ title: "the wrong world is greeted in a.txt" })]);
  c.change();

  const r = all(c, atOnce(c, [], []));

  assert.equal(r.data.merged, undefined);
  assert.deepEqual(r.data.linked, ["C1-1 with S1-1"]);
});

test("two carried notes of one defect, raised apart on different commits, are merged too (#190)", (t) => {
  const c = judged(t);
  const note = { severity: "should-fix" };

  c.review("code", [finding(note)]);
  c.change();
  c.review("security", [finding({ ...note, title: "the wrong world is greeted in a.txt" })]);
  c.change();

  const r = all(c, atOnce(c, [], []));

  assert.deepEqual(r.data.merged, ["S1-1"]);
  assert.match(c.sealed("review-security.json").earlier[0].status, /^merged: the same defect as C1-1/);

  // The lens's answer in `ran` says so too: never open (C7-1).
  const answer = r.data.ran.find((x: { lens: string }) => x.lens === "security");

  assert.match(answer.data.earlier.find((e: { id: string }) => e.id === "S1-1").status, /^merged/);
});

test("a passing lens's `waiting` names no decision the merge took away (C4-3)", (t) => {
  const c = judged(t);
  const decision = finding({ kind: "decision", title: "who may read it", scenario: "a stranger" });

  c.review("code", [decision]);
  c.change();

  // Security finishes first with the same decision; code then answers with nothing new, both waiting.
  const r = all(c, () => {
    const s = c.review("security", [{ ...decision, title: "who may read a.txt" }]);
    const k = c.review("code", []);

    return [
      { lens: "code" as const, code: k.code, out: JSON.stringify(k) },
      { lens: "security" as const, code: s.code, out: JSON.stringify(s) },
    ];
  });

  assert.deepEqual(r.data.merged, ["S1-1"]);

  const code = r.data.ran.find((x: { lens: string }) => x.lens === "code");

  assert.deepEqual(code.data.waiting, ["C1-1"]);
});

test("a quote that differs from the file only in spaces or line breaks, over any number of lines, passes the quote check", (t) => {
  const c = judged(t);

  c.commit("call.ts", ["run(", "  a,", "  b,", "  c,", "  d,", "  e,", ");", ""].join("\n"), "feat(forge): a long call");

  const commands = { commands: [] } as unknown as Parameters<typeof quoteProblem>[2];

  assert.equal(quoteProblem({ path: "call.ts", line: 1, text: "run(a, b, c, d, e,);" }, c.repo, commands), undefined);
  assert.equal(quoteProblem({ path: "call.ts", line: 3, text: "run(a, b, c, d, e,);" }, c.repo, commands), undefined, "a line or two off");
  assert.match(quoteProblem({ path: "call.ts", line: 1, text: "run(a, b, x);" }, c.repo, commands) ?? "", /does not hold/);

  // A table flattened over hundreds of lines.
  const rows = Array.from({ length: 400 }, (_, n) => `  ${n},`);

  c.commit("table.ts", ["const t = [", ...rows, "];", ""].join("\n"), "feat(forge): a long table");
  assert.equal(quoteProblem({ path: "table.ts", line: 1, text: `const t = [${rows.join(" ")}];` }, c.repo, commands), undefined);
});
