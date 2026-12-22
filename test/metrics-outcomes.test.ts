import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { taskMetrics, type Event } from "../src/metrics.ts";
import { outcomesOf } from "../src/metrics-outcomes.ts";
import type { Finding, SealedReview } from "../src/review.ts";
import { inReview } from "./harness-deliver.ts";

const finding = (id: string, extra: Partial<Finding> = {}): Finding =>
  ({
    id,
    title: `finding ${id}`,
    severity: "blocker",
    kind: "technical",
    quote: { path: "a.txt", line: 1, text: "hello world" },
    confirm: "read it",
    scenario: "it breaks",
    ...extra,
  }) as Finding;

/** A lens's last review: what it still holds open, what became of the earlier ones, what the verifier refuted. */
const sealed = (lens: "code" | "security", parts: Partial<SealedReview>): SealedReview =>
  ({ lens, head: "h", round: 2, seq: 2, at: "", spec: "", findings: [], dropped: [], earlier: [], ...parts }) as SealedReview;

test("each finding's outcome comes from what happened to it: fixed, false, intentional, irrelevant or parked", () => {
  const code = sealed("code", {
    earlier: [
      { ...finding("C1-1"), status: "fixed: the guard is in" },
      { ...finding("C1-2"), status: "declined: the path cannot be reached" },
      { ...finding("C1-3", { kind: "decision" }), status: "answered: by the user, on the pull request's preview" },
    ],
    findings: [
      finding("C2-1"),
      finding("C2-2", { severity: "nit" }),
      finding("C2-3", { kind: "question" }),
      finding("C2-4", { older: true }),
    ],
  });
  const security = sealed("security", {
    findings: [finding("S2-1", { kind: "decision" })],
    refuted: [{ ...finding("S2-2"), why: "a guard stops it" }],
  });
  // A blocker an earlier round's verifier refuted is in that round's event: the sealed review keeps only the last one's.
  const events: Event[] = [{ at: "", event: "reviewed", lens: "security", round: 1, refuted: [{ id: "S1-1", why: "never reached" }] }];

  const outcomes = Object.fromEntries(outcomesOf([code, security], events).map((o) => [o.id, o.outcome]));

  assert.deepEqual(outcomes, {
    "C1-1": "fixed",
    "C1-2": "false",
    "C1-3": "intentional",
    "C2-1": "parked",
    "C2-2": "irrelevant",
    "C2-3": "irrelevant",
    "C2-4": "irrelevant",
    "S2-1": "intentional",
    "S2-2": "false",
    "S1-1": "false",
  });
});

test("closing a task records each finding's outcome in its event log, once", (t) => {
  const c = inReview(t);
  const file = join(c.dir(), "review-code.json");
  const review = JSON.parse(readFileSync(file, "utf8"));

  review.findings.push(finding("C1-9", { severity: "nit" }));
  writeFileSync(file, JSON.stringify(review));
  c.merge();

  const summary = join(c.home, "summary.md");

  writeFileSync(summary, "Done.\n");

  const preview = c.close({ file: summary });

  assert.equal(c.close({ file: summary, approve: preview.data.hash }).code, 0);
  c.close({ file: summary });

  // Each round says how long it took: the judge's and each lens's.
  const timed = c
    .events()
    .split("\n")
    .filter((l) => /"event":"(judged|reviewed)"/.test(l))
    .map((l) => JSON.parse(l));

  assert.ok(timed.length >= 3);
  assert.ok(timed.every((e) => typeof e.seconds === "number"));

  const recorded = c
    .events()
    .split("\n")
    .filter((l) => l.includes('"event":"finding"'))
    .map((l) => JSON.parse(l));

  assert.deepEqual(
    recorded.map(({ lens, id, outcome, severity }) => ({ lens, id, outcome, severity })),
    [{ lens: "code", id: "C1-9", outcome: "irrelevant", severity: "nit" }],
  );
});

test("a task's metrics give each lens's and the judge's time, and the count per outcome", () => {
  const m = taskMetrics(
    [
      { at: "2026-12-01T10:00:00Z", event: "started" },
      { at: "2026-12-01T10:01:00Z", event: "judged", round: 1, seconds: 40 },
      { at: "2026-12-01T10:02:00Z", event: "reviewed", lens: "code", round: 1, seconds: 90 },
      { at: "2026-12-01T10:03:00Z", event: "reviewed", lens: "code", round: 2, seconds: 60 },
      { at: "2026-12-01T10:03:00Z", event: "reviewed", lens: "security", round: 1, seconds: 80 },
      { at: "2026-12-01T10:04:00Z", event: "finding", lens: "code", id: "C1-1", outcome: "fixed" },
      { at: "2026-12-01T10:04:00Z", event: "finding", lens: "code", id: "C1-2", outcome: "false" },
      { at: "2026-12-01T10:04:00Z", event: "finding", lens: "security", id: "S1-1", outcome: "fixed" },
    ],
    new Date("2027-01-01"),
  );

  assert.deepEqual(m.reviewTime, { code: 150, security: 80 });
  assert.equal(m.judgeTime, 40);
  assert.deepEqual(m.outcomes, { fixed: 2, false: 1, intentional: 0, irrelevant: 0, parked: 0 });
});

test("a log from before rounds were timed gives their time as not recorded, not zero", () => {
  const m = taskMetrics([{ at: "2026-12-01T10:00:00Z", event: "reviewed", lens: "code", round: 1 }], new Date("2027-01-01"));

  assert.deepEqual(m.reviewTime, { code: null });
  assert.equal(m.judgeTime, null);
});

test("a finding settled as merged counts with the outcome of the finding it was merged into (ADR 0027)", () => {
  const code = sealed("code", { earlier: [{ ...finding("C1-1"), status: "fixed: the guard is in" }] });
  const security = sealed("security", {
    earlier: [{ ...finding("S1-1", { severity: "should-fix" }), status: "merged: the same defect as C1-1, which the other lens raised" }],
  });
  const outcome = Object.fromEntries(outcomesOf([code, security], []).map((o) => [o.id, o.outcome]));

  assert.equal(outcome["S1-1"], "fixed");
});

test("along a chain of merges, each finding counts with the outcome of the last one it went into (ADR 0027)", () => {
  const merged = (into: string) => `merged: the same defect as ${into}, which the other lens raised`;
  const code = sealed("code", {
    earlier: [
      { ...finding("C1-1", { severity: "nit" }), status: merged("S2-1") },
      { ...finding("C3-1"), status: "fixed: the guard is in" },
    ],
  });
  const security = sealed("security", { earlier: [{ ...finding("S2-1", { severity: "should-fix" }), status: merged("C3-1") }] });
  const outcome = Object.fromEntries(outcomesOf([code, security], []).map((o) => [o.id, o.outcome]));

  assert.deepEqual([outcome["C1-1"], outcome["S2-1"]], ["fixed", "fixed"]);
});
