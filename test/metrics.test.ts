import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { metricsCommand, taskMetrics, type Event } from "../src/metrics.ts";
import { taskDir } from "../src/task.ts";
import { call, cycle, REPO_ID, withEnv } from "./harness.ts";
import { isolatedEnv, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

/** An event `s` seconds after 2026-12-01T10:00:00Z. */
const at = (s: number, event: string, fields: Record<string, unknown> = {}): Event => ({
  at: new Date(Date.UTC(2026, 11, 1, 10, 0, s)).toISOString(),
  event,
  ...fields,
});

const moved = (s: number, from: string, to: string) => at(s, "moved", { from, to });

/**
 * A task's whole life with known times: 100 s new, 200 s aligned, 300 s building the first time, a
 * judge round and a code review round sent it back after 50 s built, 400 s building again, built
 * 60 s, delivering 30 s, in review 1000 s. Pushed `a`, CI red 120 s later; pushed `b` (a fix loop),
 * reran once, CI green 90 s after its push.
 */
function life(): Event[] {
  return [
    at(0, "started", { branch: "feat/1-x", base: "main" }),
    moved(100, "new", "aligned"),
    moved(300, "aligned", "building"),
    moved(600, "building", "built"),
    at(610, "judged", { round: 1, notMet: [1] }),
    at(620, "reviewed", { lens: "code", round: 1 }),
    moved(650, "built", "building"),
    moved(1050, "building", "built"),
    at(1060, "judged", { round: 2, notMet: [] }),
    at(1070, "reviewed", { lens: "code", round: 2 }),
    at(1080, "reviewed", { lens: "security", round: 1 }),
    moved(1110, "built", "delivering"),
    at(1110, "pushed", { branch: "feat/1-x", sha: "a" }),
    at(1140, "pr-opened", { number: "1" }),
    moved(1140, "delivering", "in_review"),
    at(1230, "ci", { sha: "a", state: "failing" }),
    at(1300, "pushed", { branch: "feat/1-x", sha: "b" }),
    at(1320, "ci-rerun", { sha: "b", runs: 1 }),
    at(1390, "ci", { sha: "b", state: "green" }),
    moved(2140, "in_review", "done"),
    at(2141, "closed", { issue: "closed" }),
  ];
}

test("a task's metrics: its time in each state, its judge and review rounds, its CI waits, fix loops and reruns", () => {
  const m = taskMetrics(life(), new Date(Date.UTC(2027, 0, 1)));

  assert.deepEqual(m.states, { new: 100, aligned: 200, building: 700, built: 110, delivering: 30, in_review: 1000 });
  assert.equal(m.judgeRounds, 2);
  assert.deepEqual(m.reviewRounds, { code: 2, security: 1 });
  assert.deepEqual(m.ciWaits, [
    { sha: "a", seconds: 120, state: "failing" },
    { sha: "b", seconds: 90, state: "green" },
  ]);
  assert.equal(m.ciWait, 210);
  assert.equal(m.fixLoops, 1);
  assert.equal(m.reruns, 1);
});

test("an open task's current state runs until now, and blocked counts as a state", () => {
  const events = [at(0, "started"), moved(100, "new", "blocked"), moved(400, "blocked", "new")];
  const m = taskMetrics(events, new Date(Date.UTC(2026, 11, 1, 10, 0, 450)));

  assert.deepEqual(m.states, { new: 150, blocked: 300 });
});

test("a log from before CI was recorded gives its CI waits and fix loops as not recorded, not as zero", () => {
  const events = [at(0, "started"), moved(10, "new", "aligned"), at(20, "pushed", { branch: "feat/1-x" })];
  const m = taskMetrics(events, new Date(Date.UTC(2026, 11, 1, 10, 1, 0)));

  assert.equal(m.ciWaits, null);
  assert.equal(m.ciWait, null);
  assert.equal(m.fixLoops, null);
});

test("a CI wait counts from the push to the first time CI settled on that commit, even when it settled again", () => {
  const events = [
    at(0, "pushed", { sha: "a" }),
    at(60, "ci", { sha: "a", state: "failing" }),
    at(70, "ci-rerun", { sha: "a", runs: 1 }),
    at(200, "ci", { sha: "a", state: "green" }),
    at(300, "pushed", { sha: "b" }),
  ];
  const m = taskMetrics(events, new Date(Date.UTC(2026, 11, 1, 11)));

  // `b` has not settled: no wait yet. Green after the rerun means `b` is no fix loop.
  assert.deepEqual(m.ciWaits, [{ sha: "a", seconds: 60, state: "failing" }]);
  assert.equal(m.fixLoops, 0);
});

test("a commit pushed again keeps the CI wait of its first push", () => {
  const events = [
    at(0, "pushed", { sha: "a" }),
    at(10, "pushed", { sha: "a" }),
    at(60, "ci", { sha: "a", state: "failing" }),
    at(100, "pushed", { sha: "a" }),
    at(300, "ci", { sha: "a", state: "green" }),
  ];
  const m = taskMetrics(events, new Date(Date.UTC(2026, 11, 1, 11)));

  assert.deepEqual(m.ciWaits, [{ sha: "a", seconds: 60, state: "failing" }]);
  assert.equal(m.fixLoops, 0);
});

test("a CI wait ends when CI settled on the forge, when it says so, not when lathe saw it", () => {
  const events = [at(0, "pushed", { sha: "a" }), at(3600, "ci", { sha: "a", state: "green", settledAt: at(180, "x").at })];

  assert.deepEqual(taskMetrics(events, new Date(Date.UTC(2026, 11, 1, 11))).ciWaits, [{ sha: "a", seconds: 180, state: "green" }]);
});

test("a task never pushed has no CI to measure: its CI figures are not recorded, not zero", () => {
  const m = taskMetrics([at(0, "started"), moved(10, "new", "done")], new Date(Date.UTC(2026, 11, 1, 11)));

  assert.equal(m.ciWait, null);
  assert.equal(m.fixLoops, null);
});

test("a task pushed whose CI was never seen settling has its CI figures not recorded, not zero", () => {
  const m = taskMetrics([at(0, "pushed", { sha: "a" }), at(100, "pushed", { sha: "b" })], new Date(Date.UTC(2026, 11, 1, 11)));

  assert.equal(m.ciWait, null);
  assert.equal(m.fixLoops, null);
});

test("a push that only catches up with the base after a red CI is no fix loop", () => {
  for (const cause of ["stale-base", "red-on-base"]) {
    const events = [
      at(0, "pushed", { sha: "a" }),
      at(60, "ci", { sha: "a", state: "failing", cause }),
      at(100, "pushed", { sha: "b" }),
      at(160, "ci", { sha: "b", state: "failing", cause: "unknown" }),
      at(200, "pushed", { sha: "c" }),
    ];

    assert.equal(taskMetrics(events, new Date(Date.UTC(2026, 11, 1, 11))).fixLoops, 1, cause);
  }
});

/** A task folder written by hand: its state and its recorded log. */
function recorded(issue: string, state: string, events: Event[]) {
  const dir = taskDir(REPO_ID, issue);

  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({ issue, title: `task ${issue}`, url: "", branch: `feat/${issue}-x`, base: "main", state, updatedAt: "" }),
  );
  writeFileSync(join(dir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

function home(t: T) {
  const dir = tempDir(t);

  return (f: () => unknown) => withEnv(isolatedEnv(dir), f);
}

test("lth metrics with no issue totals the repo's closed tasks only, and counts the ones without CI recorded", (t) => {
  const inHome = home(t);

  inHome(() => {
    recorded("1", "done", life());
    recorded("2", "done", [at(0, "started"), moved(500, "new", "aligned"), moved(600, "aligned", "done"), at(601, "pushed", {})]);
    recorded("3", "building", [at(0, "started"), moved(50, "new", "aligned"), at(60, "judged", { round: 1 })]);

    const r = call(() => metricsCommand(REPO_ID, undefined));

    assert.equal(r.code, 0);
    assert.deepEqual(r.data.issues, ["1", "2"]);
    assert.equal(r.data.tasks, 2);
    assert.deepEqual(r.data.states.new, { sum: 600, mean: 300 });
    assert.deepEqual(r.data.states.aligned, { sum: 300, mean: 150 });
    assert.deepEqual(r.data.judgeRounds, { sum: 2, mean: 1 });
    assert.deepEqual(r.data.reviewRounds.code, { sum: 2, mean: 1 });
    assert.deepEqual(r.data.ciWait, { sum: 210, mean: 210, tasks: 1 });
    assert.deepEqual(r.data.fixLoops, { sum: 1, mean: 1, tasks: 1 });
    assert.equal(r.data.unrecorded, 1);
  });
});

test("lth metrics says what it does not measure: tokens and cost, and that its times are wall-clock", (t) => {
  const inHome = home(t);

  inHome(() => {
    recorded("1", "done", life());

    for (const r of [call(() => metricsCommand(REPO_ID, "1")), call(() => metricsCommand(REPO_ID, undefined))]) {
      assert.equal(r.code, 0);
      assert.deepEqual(Object.keys(r.data.notMeasured).sort(), ["cost", "tokens"]);
      assert.match(r.data.times, /wall-clock/);
    }

    assert.equal(call(() => metricsCommand(REPO_ID, "1")).data.metrics.judgeRounds, 2);
  });
});

test("lth metrics for an issue with no task says so", (t) => {
  const inHome = home(t);

  inHome(() => assert.equal(call(() => metricsCommand(REPO_ID, "9")).code, 1));
});

test("a push records its commit, and lth pr checks records CI settling on it once per state", (t) => {
  const c = cycle(t);

  const log = (): Event[] =>
    c
      .events()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Event);

  c.ready();
  assert.equal(c.pr({ approve: c.pr().data.hash }).code, 0);

  const sha = c.mem.pulls[0]!.headSha;

  assert.equal(log().find((e) => e.event === "pushed")?.sha, sha);

  c.mem.checks[sha] = [{ name: "test", state: "pending" }];
  c.checks();
  // Red settles at the first failure, whatever passed after it; green at the last check to finish.
  c.mem.checks[sha] = [
    { name: "test", state: "failure", completedAt: "2026-12-01T10:02:00.000Z" },
    { name: "e2e", state: "success", completedAt: "2026-12-01T10:20:00.000Z" },
  ];
  c.checks();
  c.checks();
  c.mem.checks[sha] = [
    { name: "test", state: "success", completedAt: "2026-12-01T10:25:00.000Z" },
    { name: "e2e", state: "success", completedAt: "2026-12-01T10:20:00.000Z" },
  ];
  c.checks();

  assert.deepEqual(
    log()
      .filter((e) => e.event === "ci")
      .map((e) => [e.sha, e.state, e.settledAt, e.cause]),
    [
      [sha, "failing", "2026-12-01T10:02:00.000Z", "unknown"],
      [sha, "green", "2026-12-01T10:25:00.000Z", undefined],
    ],
  );
});

test("lth metrics with no issue totals each lens's and the judge's time, the outcomes, and the false-positive rate", (t) => {
  const inHome = home(t);
  const outcome = (s: number, id: string, o: string) => at(s, "finding", { lens: "code", id, outcome: o });

  inHome(() => {
    recorded("1", "done", [
      at(0, "started"),
      at(10, "judged", { round: 1, seconds: 30 }),
      at(20, "reviewed", { lens: "code", round: 1, seconds: 100 }),
      outcome(30, "C1-1", "fixed"),
      outcome(30, "C1-2", "false"),
      moved(40, "new", "done"),
    ]);
    recorded("2", "done", [
      at(0, "started"),
      at(10, "judged", { round: 1, seconds: 50 }),
      at(20, "reviewed", { lens: "code", round: 1, seconds: 60 }),
      outcome(30, "C1-1", "fixed"),
      outcome(30, "C1-2", "irrelevant"),
      moved(40, "new", "done"),
    ]);
    // A task from before outcomes were recorded counts in neither the outcomes nor the rate.
    recorded("3", "done", [at(0, "started"), at(20, "reviewed", { lens: "code", round: 1 }), moved(40, "new", "done")]);

    const r = call(() => metricsCommand(REPO_ID, undefined));

    assert.deepEqual(r.data.reviewTime.code, { sum: 160, mean: 80, tasks: 2 });
    assert.deepEqual(r.data.judgeTime, { sum: 80, mean: 40, tasks: 2 });
    assert.deepEqual(r.data.outcomes, { fixed: 2, false: 1, intentional: 0, irrelevant: 1, parked: 0 });
    assert.deepEqual(r.data.falsePositives, { rate: 0.25, false: 1, findings: 4, tasks: 2 });
  });
});
