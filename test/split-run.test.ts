import { test } from "node:test";
import assert from "node:assert/strict";
import type { RawIssue } from "../src/contract.ts";
import { runPlan } from "../src/run.ts";
import { appendFileSync } from "node:fs";
import { type State, taskDir, taskFiles, writeState } from "../src/task.ts";
import { call, issueOf, memHub, REPO_ID, useHome } from "./harness.ts";
import { tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

const child = (id: string, state: RawIssue["state"] = "open", criteria = true): RawIssue => ({
  ...issueOf(),
  id,
  title: `Child ${id}`,
  state,
  body: criteria ? `Part of #20 (see its spec).\n\n## Criteria\n- [ ] It works.\n` : "Part of #20.\n\n## Proposal\nx\n",
  comments: [],
});

/**
 * A parent 20 with children 21 to 24 in an in-memory tracker: `links` are [child, blocker] pairs and
 * `tasks` the state of each child's task, when it has one.
 */
/**
 * `merged` is a task done through lth work close (its `closed` event); `done` alone is one moved there by
 * hand. `bases` stacks a started child's task on another's branch.
 */
function setup(
  t: T,
  opts: { links?: [string, string][]; tasks?: Record<string, State | "merged">; issues?: RawIssue[]; bases?: Record<string, string> } = {},
) {
  useHome(t);

  const mem = memHub(opts.issues ?? [{ ...child("20"), title: "Parent" }, child("21"), child("22"), child("23"), child("24")]);

  for (const i of mem.store.keys()) if (i !== "20" && Number(i) > 20 && Number(i) < 30) mem.hub.setParent(i, "20");

  for (const [c, b] of opts.links ?? []) mem.hub.block(c, b, false);

  for (const [issue, state] of Object.entries(opts.tasks ?? {})) {
    const dir = taskDir(REPO_ID, issue);
    const on = opts.bases?.[issue];

    writeState(dir, {
      issue,
      title: `Child ${issue}`,
      url: "",
      branch: `feat/${issue}-child`,
      base: on === undefined ? "main" : `feat/${on}-child`,
      state: state === "merged" ? "done" : state,
      updatedAt: "2026-12-21T00:00:00Z",
    });

    if (state === "merged") appendFileSync(taskFiles(dir).events, JSON.stringify({ event: "closed", issue: "already" }) + "\n");
  }

  const plan = (next = false) => call(() => runPlan(mem.hub, REPO_ID, "20", "main", next));

  return { mem, plan };
}

const ids = (children: { id: string }[]) => children.map((c) => c.id);

test("the plan lists the open children in dependency order, each with the branch it stacks on and its task's state", (t) => {
  const { plan } = setup(t, {
    links: [
      ["21", "23"],
      ["22", "21"],
    ],
    tasks: { "23": "in_review" },
  });
  const r = plan();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(ids(r.data.children), ["23", "21", "22", "24"]);

  const by = Object.fromEntries(r.data.children.map((c: { id: string }) => [c.id, c]));

  assert.deepEqual(by["23"].stacksOn, null, "no blocker: from the base");
  assert.equal(by["23"].task, "in_review");
  assert.equal(by["23"].branch, "feat/23-child");
  assert.deepEqual(by["21"].stacksOn, { issue: "23", branch: "feat/23-child" });
  assert.equal(by["21"].task, null);
  assert.deepEqual(by["22"].stacksOn, { issue: "21", branch: null }, "its blocker has no task yet");
  assert.deepEqual(by["24"].stacksOn, null, "an independent child never hangs from another");
});

test("a closed child is left out of the plan and counts as merged for the ones it blocked", (t) => {
  const { plan } = setup(t, {
    issues: [{ ...child("20"), title: "Parent" }, child("21", "closed"), child("22")],
    links: [["22", "21"]],
  });
  const r = plan();

  assert.deepEqual(ids(r.data.children), ["22"]);
  assert.deepEqual(r.data.merged, ["21"]);
  assert.equal(r.data.children[0].stacksOn, null);
});

test("the plan refuses a parent with no children, a cycle among them and an open child without criteria", (t) => {
  const none = setup(t, {
    issues: [
      { ...child("20"), title: "Parent" },
      { ...child("30"), title: "Alone" },
    ],
  });

  assert.equal(none.plan().code, 3);
  assert.match(none.plan().error!, /no children/);

  const cycle = setup(t, {
    links: [
      ["21", "22"],
      ["22", "23"],
      ["23", "21"],
    ],
  });
  const withTail = setup(t, {
    links: [
      ["21", "22"],
      ["22", "21"],
      ["24", "21"],
    ],
  }).plan();

  assert.match(withTail.error!, /cycle: #21, #22$/, "a child that only depends on the cycle is not named (C1-5)");

  // Between two cycles, a child on neither is not named (C2-2).
  const between = setup(t, {
    issues: [{ ...child("20"), title: "Parent" }, ...["21", "22", "23", "24", "25"].map((id) => child(id))],
    links: [
      ["21", "22"],
      ["22", "21"],
      ["23", "21"],
      ["24", "23"],
      ["24", "25"],
      ["25", "24"],
    ],
  }).plan();

  assert.match(between.error!, /cycle: #21, #22, #24, #25$/);

  const c = cycle.plan();

  assert.equal(c.code, 3);
  assert.match(c.error!, /cycle/);
  assert.match(c.error!, /#21/);

  const vague = setup(t, {
    issues: [{ ...child("20"), title: "Parent" }, child("21"), child("22", "open", false), child("23", "closed", false)],
  });
  const v = vague.plan();

  assert.equal(v.code, 3);
  assert.match(v.error!, /#22/);
  assert.doesNotMatch(v.error!, /#23/, "a closed child needs no criteria");
});

test("two open blockers on branches apart: the child waits until one is merged", (t) => {
  const { plan } = setup(t, {
    links: [
      ["23", "21"],
      ["23", "22"],
    ],
  });
  const by = Object.fromEntries(plan().data.children.map((c: { id: string }) => [c.id, c]));

  assert.deepEqual(by["23"].stacksOn, { issue: "22", branch: null });
  assert.deepEqual(by["23"].waitsFor, ["21"]);

  // Stacked one on the other, both are in its stack: nothing to wait for.
  const chain = setup(t, {
    links: [
      ["22", "21"],
      ["23", "21"],
      ["23", "22"],
    ],
  });
  const on = Object.fromEntries(chain.plan().data.children.map((c: { id: string }) => [c.id, c]));

  assert.deepEqual(on["23"].stacksOn, { issue: "22", branch: null });
  assert.equal(on["23"].waitsFor, undefined);
});

test("a blocked child stops every child that depends on it, directly or not, and the others go on", (t) => {
  const { plan } = setup(t, {
    links: [
      ["22", "21"],
      ["23", "22"],
    ],
    tasks: { "21": "blocked" },
  });
  const r = plan(true);
  const by = Object.fromEntries(r.data.children.map((c: { id: string }) => [c.id, c]));

  assert.deepEqual(by["21"].stopped, { by: "21", why: "its task is blocked" });
  assert.deepEqual(by["22"].stopped, { by: "21", why: "its task is blocked" });
  assert.deepEqual(by["23"].stopped, { by: "21", why: "its task is blocked" });
  assert.equal(by["24"].stopped, undefined);
  assert.deepEqual(r.data.next, { issue: "24", after: null, command: "lth work start 24" });
});

test("an open blocker outside the split stops the child and those that depend on it", (t) => {
  const { mem, plan } = setup(t, {
    issues: [{ ...child("20"), title: "Parent" }, child("21"), child("22"), { ...child("40"), title: "Elsewhere" }],
    links: [
      ["21", "40"],
      ["22", "21"],
    ],
  });
  const by = Object.fromEntries(plan().data.children.map((c: { id: string }) => [c.id, c]));

  assert.deepEqual(by["21"].stopped, { by: "21", why: "blocked by #40, outside the split" });
  assert.deepEqual(by["22"].stopped, { by: "21", why: "blocked by #40, outside the split" });

  // Its task merged through lth work close, the issue still open: it stops nothing (C4-2).
  const mergedOutside = setup(t, {
    issues: [{ ...child("20"), title: "Parent" }, child("21"), { ...child("40"), title: "Elsewhere" }],
    links: [["21", "40"]],
    tasks: { "40": "merged" },
  });

  assert.equal(mergedOutside.plan().data.children[0].stopped, undefined);

  mem.hub.closeIssue("40");

  assert.equal(plan().data.children[0].stopped, undefined, "a closed outside blocker stops nothing");
});

test("--next names the next child and its start command, stacked on its blocker once that is in review", (t) => {
  const first = setup(t, { links: [["22", "21"]] });

  assert.deepEqual(first.plan(true).data.next, { issue: "21", after: null, command: "lth work start 21" });

  const stacked = setup(t, { links: [["22", "21"]], tasks: { "21": "in_review" } });

  assert.deepEqual(stacked.plan(true).data.next, { issue: "22", after: "21", command: "lth work start 22 --after 21" });

  const merged = setup(t, { links: [["22", "21"]], tasks: { "21": "merged" } });

  assert.deepEqual(
    merged.plan(true).data.next,
    { issue: "22", after: null, command: "lth work start 22" },
    "a done task whose issue is still open is merged: the next starts from the base (C1-1)",
  );
  assert.deepEqual(merged.plan().data.merged, ["21"]);

  // Moved to done by hand, without lth work close seeing it merged: not merged, the next stacks on it (S3-1).
  const byHand = setup(t, { links: [["22", "21"]], tasks: { "21": "done" } }).plan(true);

  assert.deepEqual(byHand.data.next, { issue: "22", after: "21", command: "lth work start 22 --after 21" });

  // A started child stacks where its task really is: 22 went from the base, so 23 waits for 21 (C4-1).
  const real = setup(t, {
    issues: [{ ...child("20"), title: "Parent" }, child("21"), child("22"), child("23")],
    links: [
      ["22", "21"],
      ["23", "21"],
      ["23", "22"],
    ],
    tasks: { "21": "in_review", "22": "in_review" },
  }).plan(true);
  const by = Object.fromEntries(real.data.children.map((c: { id: string }) => [c.id, c]));

  assert.equal(by["22"].stacksOn, null);
  assert.deepEqual(by["23"].waitsFor, ["21"]);
  assert.equal(real.data.stop.reason, "waiting");

  const stackedReal = setup(t, {
    links: [
      ["22", "21"],
      ["23", "21"],
      ["23", "22"],
    ],
    tasks: { "21": "in_review", "22": "in_review" },
    bases: { "22": "21" },
  }).plan(true);

  assert.deepEqual(stackedReal.data.next, { issue: "23", after: "22", command: "lth work start 23 --after 22" });

  // Two blockers apart, one merged: no more waiting, it stacks on the other (C1-2).
  const one = setup(t, {
    links: [
      ["23", "21"],
      ["23", "22"],
    ],
    tasks: { "21": "merged", "22": "in_review" },
  }).plan(true);

  assert.deepEqual(one.data.next, { issue: "23", after: "22", command: "lth work start 23 --after 22" });
});

test("--next says why the run stops: a child in flight, every remaining child stopped, or none left", (t) => {
  const busy = setup(t, { links: [["22", "21"]], tasks: { "21": "building" } }).plan(true);

  assert.equal(busy.data.next, null);
  assert.deepEqual(busy.data.stop, { reason: "in-flight", issue: "21", detail: "finish #21 first: one child at a time" });

  const stuck = setup(t, {
    issues: [{ ...child("20"), title: "Parent" }, child("21"), child("22")],
    links: [["22", "21"]],
    tasks: { "21": "blocked" },
  }).plan(true);

  assert.equal(stuck.data.next, null);
  assert.equal(stuck.data.stop.reason, "stopped");
  assert.deepEqual(stuck.data.stop.issues, ["21", "22"]);

  const waiting = setup(t, {
    issues: [{ ...child("20"), title: "Parent" }, child("21"), child("22"), child("23")],
    links: [
      ["23", "21"],
      ["23", "22"],
    ],
    tasks: { "21": "in_review", "22": "in_review" },
  }).plan(true);

  assert.equal(waiting.data.next, null);
  assert.equal(waiting.data.stop.reason, "waiting");
  assert.deepEqual(waiting.data.stop.issues, ["23"]);

  // The only child left started and blocked: stopped, not none left (C1-3).
  const blockedLast = setup(t, { issues: [{ ...child("20"), title: "Parent" }, child("21")], tasks: { "21": "blocked" } }).plan(true);

  assert.equal(blockedLast.data.stop.reason, "stopped");
  assert.deepEqual(blockedLast.data.stop.issues, ["21"]);

  // A stopped child already in review needs nothing: the others only wait (C1-4).
  const reviewOnly = setup(t, {
    issues: [
      { ...child("20"), title: "Parent" },
      child("21"),
      child("22"),
      child("23"),
      child("24"),
      { ...child("40"), title: "Elsewhere" },
    ],
    links: [
      ["21", "40"],
      ["24", "22"],
      ["24", "23"],
    ],
    tasks: { "21": "in_review", "22": "in_review", "23": "in_review" },
  }).plan(true);

  assert.equal(reviewOnly.data.stop.reason, "waiting");
  assert.deepEqual(reviewOnly.data.stop.issues, ["24"]);

  const over = setup(t, {
    issues: [{ ...child("20"), title: "Parent" }, child("21"), child("22", "closed")],
    tasks: { "21": "in_review" },
  }).plan(true);

  assert.equal(over.data.next, null);
  assert.equal(over.data.stop.reason, "none-left");

  // Every child merged: the split is done, and the parent is closed next (#165).
  const all = setup(t, { issues: [{ ...child("20"), title: "Parent" }, child("21", "closed"), child("22", "closed")] }).plan(true);

  assert.deepEqual(all.data.stop, { reason: "done", detail: "every child is merged: close the parent with lth work close 20" });
});

test("a child written by someone other than the user is marked, and --next says so", (t) => {
  const { plan } = setup(t, { issues: [{ ...child("20"), title: "Parent" }, { ...child("21"), author: "someone-else" }, child("22")] });
  const r = plan(true);

  assert.equal(r.data.children[0].byOthers, true);
  assert.equal(r.data.children[0].title, "An issue by someone-else", "its title never reaches the session (S3-2)");
  assert.equal(r.data.children[1].byOthers, undefined);
  assert.deepEqual(r.data.next, { issue: "21", after: null, command: "lth work start 21", byOthers: true });
});

test("a dropped child is stopped, never stacked on, and stops the ones that depend on it (#165)", (t) => {
  const { plan } = setup(t, {
    issues: [{ ...child("20"), title: "Parent" }, child("21"), child("22")],
    links: [["22", "21"]],
    tasks: { "21": "done" },
  });

  appendFileSync(taskFiles(taskDir(REPO_ID, "21")).events, JSON.stringify({ event: "dropped", reason: "not needed" }) + "\n");

  const r = plan(true);
  const by = Object.fromEntries(r.data.children.map((c: { id: string }) => [c.id, c]));

  assert.equal(by["21"].dropped, true);
  assert.deepEqual(by["22"].stopped, { by: "21", why: "its task was dropped: nothing to stack on" });
  assert.equal(r.data.next, null);
  assert.equal(r.data.stop.reason, "stopped");
  assert.deepEqual(r.data.stop.issues, ["21", "22"]);
  // The way past it is said (C7-1).
  assert.match(r.data.stop.detail, /#21 dropped: close its issue .* or take it out of the split \(lth issue parent <child> --remove 20\)/);
});

test("a dropped child whose issue the user closed is their word: the run is done, naming it (C3-1)", (t) => {
  const { plan } = setup(t, {
    issues: [{ ...child("20"), title: "Parent" }, child("21", "closed"), child("22", "closed")],
    tasks: { "21": "done" },
  });

  appendFileSync(taskFiles(taskDir(REPO_ID, "21")).events, JSON.stringify({ event: "dropped", reason: "not needed" }) + "\n");

  const r = plan(true);

  assert.deepEqual(r.data.dropped, ["21"]);
  assert.equal(r.data.stop.reason, "done");
  assert.match(r.data.stop.detail, /#21 dropped, not merged/);
});

test("a stop names every child that stops the run by itself, a dropped one and one blocked outside (C8-1)", (t) => {
  const { plan } = setup(t, {
    issues: [{ ...child("20"), title: "Parent" }, child("21"), child("22"), { ...child("40"), title: "Elsewhere" }],
    links: [["22", "40"]],
    tasks: { "21": "done" },
  });

  appendFileSync(taskFiles(taskDir(REPO_ID, "21")).events, JSON.stringify({ event: "dropped", reason: "not needed" }) + "\n");

  const detail = plan(true).data.stop.detail;

  assert.match(detail, /#22: blocked by #40, outside the split/);
  assert.match(detail, /#21 dropped/);
});

test("a stop through a child already in review names that child and what blocks it (C9-1)", (t) => {
  const { plan } = setup(t, {
    issues: [{ ...child("20"), title: "Parent" }, child("21"), child("22"), { ...child("40"), title: "Elsewhere" }],
    links: [
      ["21", "40"],
      ["22", "21"],
    ],
    tasks: { "21": "in_review" },
  });

  const r = plan(true);

  assert.equal(r.data.stop.reason, "stopped");
  assert.match(r.data.stop.detail, /^#21: blocked by #40, outside the split, solve what blocks it$/);
});
