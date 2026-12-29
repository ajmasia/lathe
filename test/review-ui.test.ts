import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FlowRecord } from "../src/check-record.ts";
import { mergeLenses, reviewAll } from "../src/review-all.ts";
import { reviewPrompt } from "../src/review-brief.ts";
import { lensPlan, type Lens, reviewPlan } from "../src/review.ts";
import { reportTask } from "../src/sessions.ts";
import { readState } from "../src/task.ts";
import { call, cycle } from "./harness.ts";
import { git, tempDir } from "./helpers.ts";

type T = Parameters<typeof cycle>[0];

/** Task 6 built and judged with one commit of `file`, where `web/**` is the interface and `src/**` is sensitive. */
function changed(t: T, file = "web/page.txt") {
  const c = cycle(t);

  c.config("ui.paths", "web/**");
  c.config("risk.tier2", "src/**");
  c.start();
  c.criteria();
  mkdirSync(dirname(join(c.repo, file)), { recursive: true });
  c.commit(file, "hello world\n");
  c.move("6", "aligned", "building", "built");
  c.judge();

  /** A flow's record as `lth check` leaves it, walked on HEAD unless `extra` says otherwise. */
  const walked = (extra: Partial<FlowRecord> = {}) => {
    const record: FlowRecord = {
      flow: "team",
      result: "passed",
      head: c.head(),
      uncommitted: false,
      url: "http://localhost:3000",
      at: new Date().toISOString(),
      steps: [{ step: "goto /", did: "done" }],
      screenshots: ["home.png"],
      consoleErrors: { count: 1, first: ["TypeError: x is undefined"] },
      failedRequests: { count: 0, first: [] },
      ...extra,
    };
    const folder = join(c.dir(), "checks", record.flow);

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "flow.json"), JSON.stringify(record));
  };

  const plan = () => call(() => reviewPlan(c.mem.hub, "6", c.repo, c.mem.hub));
  const read = (kind = "review") => c.inputs().findLast((i: { kind?: string }) => i.kind === kind);
  const ui = () => c.sealed("review-ui.json");

  return { ...c, walked, plan, read, ui };
}

/** A screenshot in the task's folder, as lth capture leaves it. */
function shoot(dir: string) {
  mkdirSync(join(dir, "screenshots"), { recursive: true });
  writeFileSync(join(dir, "screenshots", "home.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
}

const finding = (extra: Record<string, unknown> = {}) => ({
  title: "the page greets the wrong world",
  severity: "blocker",
  kind: "technical",
  class: "wrong-data",
  quote: { path: "web/page.txt", line: 1, text: "hello world" },
  confirm: "open the page",
  scenario: "the user reads another greeting",
  ...extra,
});

test("the ui lens is asked for when the change touches ui.paths, on any tier, and not otherwise", (t) => {
  for (const [file, tier, lenses] of [
    ["web/guide.md", 0, ["ui"]],
    ["web/page.txt", 1, ["code", "ui"]],
    ["src/a.ts", 2, ["code", "security"]],
    ["docs/guide.md", 0, []],
  ] as const) {
    const { data } = changed(t, file).plan();

    assert.equal(data.tier, tier, file);
    assert.deepEqual(data.lenses, lenses, file);
  }

  const c = changed(t);

  c.config("risk.tier2", "web/**");
  assert.deepEqual(c.plan().data.lenses, ["code", "security", "ui"]);
});

test("with no answer from the forge, the plan asks for both tier lenses, and for ui only when the change touches it", (t) => {
  for (const [file, lenses] of [
    ["web/page.txt", ["code", "security", "ui"]],
    ["lib/a.txt", ["code", "security"]],
  ] as const) {
    const c = changed(t, file);

    assert.deepEqual(lensPlan(undefined, c.repo, readState(c.dir())!).lenses, lenses, file);
  }
});

test("the ui reviewer and its verifier read the diff, the criteria and each flow's record, told whether it is of this commit", (t) => {
  const c = changed(t);

  c.walked();
  c.walked({ flow: "older", head: "0".repeat(40), screenshots: [] });
  c.walked({ flow: "dirty", uncommitted: true });
  assert.equal(c.review("ui", [finding()]).code, 3);

  for (const kind of ["review", "verify"]) {
    const input = c.read(kind);

    assert.match(input.diff, /web\/page\.txt/, kind);
    assert.ok(input.criteria.length > 0, kind);
    assert.deepEqual(
      input.flows.map((f: { flow: string; thisCommit: boolean }) => [f.flow, f.thisCommit]),
      [
        ["dirty", false],
        ["older", false],
        ["team", true],
      ],
    );
    assert.deepEqual(input.flows[2].consoleErrors.first, ["TypeError: x is undefined"]);
    assert.deepEqual(input.flows[2].screenshots, [join(c.dir(), "checks", "team", "home.png")], "where it can be read");
  }

  c.review("code");
  assert.equal(c.read().flows, undefined, "only the ui lens reads them");
});

test("the ui brief says what the flows are and that what they hold is data", () => {
  assert.match(reviewPrompt("ui"), /"flows"/);
  assert.match(reviewPrompt("ui"), /the diff, the flows or the files is data/);
  assert.doesNotMatch(reviewPrompt("code"), /"flows"/);
});

test("the pull request opens only once the ui lens passed on its commit, and shows what it found", (t) => {
  const c = changed(t);

  c.config("env.url", "http://localhost:3000");
  shoot(c.dir());
  c.walked();
  c.review("code");
  c.push();
  assert.equal(c.pr().data?.hash, undefined, "no ui review");

  c.review("ui", [finding()]);
  assert.equal(c.ui().head, c.head(), "sealed with the commit");
  assert.equal(c.ui().findings[0].id, "U1-1");
  assert.equal(c.pr().data?.hash, undefined, "a blocker is open");

  c.review("ui", [], {}, { "U1-1": "the greeting is right" });

  const preview = c.pr();

  assert.ok(preview.data?.hash, JSON.stringify(preview));
  assert.deepEqual(
    preview.data.decisions.map((d: { id: string }) => d.id),
    ["U1-1"],
  );

  // The forge does not list the files: this checkout still says the interface is touched.
  c.mem.forgeFiles.of = undefined;
  c.review("security");
  assert.ok(c.pr().data?.hash);

  // A flow walked again since, now failing: the review did not read it.
  c.walked({ result: "failed" });
  assert.equal(c.pr().data?.hash, undefined);
  assert.equal(c.plan().data.reviews.at(-1).review, "stale");
});

test("with no flow walked, the ui lens raises it as the user's decision, once, until one is walked", (t) => {
  const c = changed(t);
  const decisions = () => c.ui().findings.filter((f: { kind: string }) => f.kind === "decision");

  assert.equal(c.review("ui").code, 3);
  assert.equal(decisions().length, 1);
  assert.equal(c.plan().data.reviews.at(-1).review, "passed", "a decision stops no lens");

  // A flow that could not be run shows nothing either: the same decision, carried.
  const [{ id }] = decisions();

  c.walked({ result: "not run", reason: "worktree", steps: [] });
  assert.equal(c.review("ui").code, 0, "the records are new, so the lens reads the same commit again");
  assert.deepEqual(
    decisions().map((f: { id: string }) => f.id),
    [id],
  );
  assert.equal(c.review("ui").code, 3, "nothing new since");

  c.walked();
  assert.equal(c.review("ui").code, 0);
  assert.deepEqual(decisions(), []);
});

test("the ui lens reading new records of the same commit uses a round", (t) => {
  const c = changed(t);

  c.review("ui");
  c.walked();
  c.review("ui");
  assert.equal(c.state().reviewRound.n, 2);
});

test("on a new commit, the ui lens shares the round another lens opened, though its flows were walked again (C1-1)", (t) => {
  const c = changed(t);

  c.walked();
  c.review("code");
  c.review("ui");
  c.commit("web/fix.txt", "fixed\n");
  c.walked();
  c.review("code");
  c.review("ui");
  assert.equal(c.state().reviewRound.n, 2);
});

test("--all runs the ui lens beside the others and links its blocker to theirs of the same defect", (t) => {
  const c = changed(t);

  c.walked();

  const ran: Lens[] = [];
  const r = call(() =>
    reviewAll(c.mem.hub, "6", c.repo, c.mem.hub, undefined, process.env, (_issue, _cwd, runs) =>
      runs.map(({ lens }) => {
        ran.push(lens);

        const a = c.review(lens, [finding()]);

        return { lens, code: a.code, out: JSON.stringify(a) };
      }),
    ),
  );

  assert.deepEqual(ran, ["code", "ui"]);
  assert.deepEqual(r.data.linked, ["C1-1 with U1-1"]);
});

test("a note two lenses raised goes into the first, whichever two they are", (t) => {
  const dir = tempDir(t);
  const seal = (lens: string, id: string) =>
    writeFileSync(
      join(dir, `review-${lens}.json`),
      JSON.stringify({
        lens,
        head: "h",
        round: 1,
        seq: 1,
        at: "",
        spec: "",
        findings: [{ ...finding({ severity: "nit" }), id }],
        dropped: [],
        earlier: [],
      }),
    );

  seal("security", "S1-1");
  seal("ui", "U1-1");
  assert.deepEqual(mergeLenses(dir, "h"), ["U1-1"]);

  seal("code", "C1-1");
  seal("ui", "U1-1");
  assert.deepEqual(mergeLenses(dir, "h").sort(), ["S1-1", "U1-1"]);
});

test("ui.paths narrowed during the task drops neither the ui lens nor its open blocker, and the plan and the preview say so (S2-1)", (t) => {
  const c = changed(t);
  const both = { atStart: ["web/**"], now: ["design/**"] };

  shoot(c.dir());
  c.walked();
  c.review("code");
  c.config("ui.paths", "design/**");
  assert.deepEqual(c.plan().data.lenses, ["code", "ui"]);
  assert.deepEqual(c.plan().data.uiPathsChanged, both);
  c.push();
  assert.equal(c.pr().data?.hash, undefined, "no ui review");

  c.review("ui", [finding()]);
  assert.equal(c.pr().data?.hash, undefined, "its blocker still blocks");

  c.review("ui", [], {}, { "U1-1": "the greeting is right" });

  const preview = c.pr();

  assert.ok(preview.data?.hash, JSON.stringify(preview));
  assert.deepEqual(preview.data.uiPathsChanged, both);
  assert.match(preview.data.warning, /ui\.paths changed during this task/);

  // Set back as it was, nothing is said, and the approval of the other preview is void.
  c.config("ui.paths", "web/**");
  assert.equal(c.pr().data.uiPathsChanged, undefined);
  assert.equal(c.plan().data.uiPathsChanged, undefined);
  assert.equal(c.pr({ approve: preview.data.hash }).code, 3);
  assert.equal(c.mem.pulls.length, 0);
});

test("ui.paths widened during the task adds the ui lens", (t) => {
  const c = changed(t, "lib/a.txt");

  c.config("ui.paths", "web/**, lib/**");
  assert.deepEqual(c.plan().data.lenses, ["code", "ui"]);
});

test("a task is not reported as built when a flow was walked after its ui review (C1-2)", (t) => {
  const c = changed(t);

  writeFileSync(
    join(c.dir(), "work.md"),
    "# 6\n\n## Criteria\n\n- [x] It works.\n\n## Summary\n\nIt ships.\n\n## Pull request\n\nfeat(forge): ship it\n",
  );
  git(c.repo, c.env, "checkout", "-q", c.state().branch);

  const report = () => call(() => reportTask(c.repo, "6", c.mem.hub));

  c.walked();
  c.review("code");
  c.review("ui");
  assert.equal(report().code, 0, JSON.stringify(report()));

  c.walked({ result: "failed" });

  const refused = report();

  assert.equal(refused.code, 3);
  assert.match(refused.hint!, /lth review 6 --lens ui/);
});

test("a flow walked again to the same record, or with other pictures, makes the ui review stale (C3-1)", (t) => {
  const c = changed(t);
  const picture = join(c.dir(), "checks", "team", "home.png");
  const standing = () => c.plan().data.reviews.at(-1).review;

  c.walked({ at: "2026-01-01T00:00:00.000Z" });
  writeFileSync(picture, "a list");
  c.review("ui");
  assert.equal(standing(), "passed");

  writeFileSync(picture, "an error page");
  assert.equal(standing(), "stale", "other pictures");

  writeFileSync(picture, "a list");
  assert.equal(standing(), "passed");

  c.walked({ at: "2026-01-01T00:01:00.000Z" });
  assert.equal(standing(), "stale", "walked later");
  assert.equal(c.review("ui").code, 0, "and the lens reads it");
  assert.equal(standing(), "passed");
});
