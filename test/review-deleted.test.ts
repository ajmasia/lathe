import { test } from "node:test";
import assert from "node:assert/strict";
import { cycle } from "./harness.ts";
import { git } from "./helpers.ts";
import { join } from "node:path";

type T = Parameters<typeof cycle>[0];

/** A task judged whose branch deletes the guard of guard.ts that its base holds. */
function deletesGuard(t: T) {
  const c = cycle(t);

  c.built();
  c.judge();
  c.commit("guard.ts", "export function open(user) {\n  check(user);\n  return read();\n}\n", "feat(forge): a guard");
  git(c.repo, c.env, "push", "-q", "origin", "HEAD:main");
  git(c.repo, c.env, "update-ref", "refs/remotes/origin/main", "HEAD");
  c.commit("guard.ts", "export function open(user) {\n  return read();\n}\n", "refactor(forge): simpler open");

  return c;
}

const finding = (quote: Record<string, unknown>) => ({
  title: "open no longer checks the user",
  severity: "blocker",
  kind: "technical",
  class: "missing-check",
  quote: { path: "guard.ts", deleted: true, ...quote },
  confirm: "read the diff of guard.ts",
  scenario: "any user reads what only a checked one could",
});

test("a blocker quoting a line the change deletes, confirmed by the verifier, blocks", (t) => {
  const c = deletesGuard(t);
  const r = c.review("code", [finding({ line: 2, text: "check(user);" })]);

  assert.equal(r.code, 3, JSON.stringify(r.error));

  const [f] = c.sealed("review-code.json").findings;

  assert.deepEqual(
    [f.title, f.older, f.verified, f.quote.deleted],
    ["open no longer checks the user", undefined, "the verifier: confirmed", true],
  );

  const verifier = c.inputs().find((i: { kind: string }) => i.kind === "verify") as { finding: { quote: { deleted?: boolean } } };

  assert.equal(verifier.finding.quote.deleted, true, "the verifier is told the code is gone");
});

test("a finding quoting a deleted line that the diff does not show is dropped as an invented quote", (t) => {
  const c = deletesGuard(t);

  c.review("code", [
    finding({ line: 2, text: "authorize(user);" }),
    finding({ line: 40, text: "check(user);" }),
    finding({ line: 3, text: "return read();" }),
  ]);

  const sealed = c.sealed("review-code.json");

  assert.deepEqual(sealed.findings, []);
  assert.deepEqual(
    sealed.dropped.map((d: { why: string }) => d.why),
    [
      "the change deletes no such text at guard.ts:2",
      "the change deletes no such text at guard.ts:40",
      "the change deletes no such text at guard.ts:3",
    ],
  );
});

test("past the third round, a deleted line is checked against the fix's diff the reviewer was shown (C1-1, S1-1)", (t) => {
  const c = cycle(t);

  c.built();
  c.judge();
  // The branch itself adds the guard: the whole change's diff never deletes it, only the later fix's does.
  c.commit("guard.ts", "export function open(user) {\n  check(user);\n  return read();\n}\n", "feat(forge): a guard");

  for (let n = 1; n <= 3; n++) {
    c.review("code");
    c.commit(`n${n}.txt`, `${n}\n`, `fix(forge): n${n}`);
  }

  c.commit("guard.ts", "export function open(user) {\n  return read();\n}\n", "refactor(forge): simpler open");
  c.review("code", [finding({ line: 2, text: "check(user);" })]);

  const sealed = c.sealed("review-code.json");

  assert.equal(sealed.round, 4);
  assert.deepEqual(
    sealed.findings.map((f: { title: string }) => f.title),
    ["open no longer checks the user"],
    JSON.stringify(sealed.dropped),
  );
});

test("a deleted quote's path is read as any quote's: ./ or absolute inside the repo (C1-2, S1-2)", (t) => {
  const c = deletesGuard(t);

  c.review("code", [
    finding({ path: "./guard.ts", line: 2, text: "check(user);" }),
    finding({ path: join(c.repo, "guard.ts"), line: 2, text: "check(user);" }),
  ]);

  const sealed = c.sealed("review-code.json");

  assert.deepEqual(
    sealed.dropped.filter((d: { why: string }) => /deletes no such text/.test(d.why)),
    [],
  );
  assert.equal(sealed.findings[0].quote.path, "guard.ts");
});
