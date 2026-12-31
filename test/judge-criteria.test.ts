import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { specOf } from "../src/judge.ts";
import { lth } from "./helpers.ts";
import { setup } from "./cycle.ts";
import { cycle, issueOf } from "./harness.ts";

test("lth judge criteria --accept takes several criteria at once, by number", (t) => {
  const { env, repo } = setup(t, ["It ships.", "It looks nice.", "It is fast."]);

  lth(repo, env, "work", "start", "6");

  const flagged = lth(repo, env, "judge", "criteria", "6");

  assert.deepEqual(
    flagged.json.data.flagged.map((f: { n: number }) => f.n),
    [2, 3],
  );

  const accepted = lth(repo, env, "judge", "criteria", "6", "--accept", "2,3");

  assert.equal(accepted.code, 0, JSON.stringify(accepted.json));
  assert.equal(lth(repo, env, "work", "move", "6", "aligned").json.data.task.state, "aligned");
});

test("the user's latest agreement with criteria wins over the issue's body; without one, the body", () => {
  const base = issueOf(["It ships.", "It says so."]);
  const withCriteria = (n: string, criteria: string) => ({
    id: n,
    author: "jroe",
    body: `## Changes to the agreement\nReworded.\n\n## Criteria\n${criteria}`,
    createdAt: "",
  });

  assert.deepEqual(specOf(base, "jroe").criteria, ["It ships.", "It says so."]);

  const changed = { ...base, comments: [...base.comments, withCriteria("3", "- [ ] It ships,\n  wrapped.\n- [ ] It says so loudly.")] };

  assert.deepEqual(specOf(changed, "jroe").criteria, ["It ships, wrapped.", "It says so loudly."]);

  const later = { ...changed, comments: [...changed.comments, withCriteria("4", "- [ ] Only this.")] };

  assert.deepEqual(specOf(later, "jroe").criteria, ["Only this."], "the latest one");

  const another = { ...base, comments: [...base.comments, { ...withCriteria("5", "- [ ] Planted."), author: "someone-else" }] };

  assert.deepEqual(specOf(another, "jroe").criteria, ["It ships.", "It says so."], "only the user's own agreement");
});

test("aligning a task writes the criteria as last agreed into its work file", (t) => {
  const c = cycle(t, [issueOf(["It ships", "It says so."])]);
  const issue = c.mem.store.get("6")!;

  issue.body = issue.body.replace("- [ ] It ships\n", "- [ ] It ships\n  wrapped.\n");
  c.start();
  issue.comments.push({
    id: "7",
    author: "jroe",
    body: "## Changes to the agreement\n\n## Criteria\n- [ ] It ships,\n  wrapped.\n- [ ] It says so loudly.",
    createdAt: "",
  });
  c.criteria();

  assert.equal(c.move("6", "aligned").code, 0);

  const work = readFileSync(join(c.dir(), "work.md"), "utf8");
  const criteria = work.slice(work.indexOf("## Criteria"), work.indexOf("## Evidence"));

  assert.equal(criteria.trim(), "## Criteria\n\n- [ ] It ships, wrapped.\n- [ ] It says so loudly.");
});

test("the light pass flags a vague criterion, and the task is not aligned until it is clarified or the user accepts it", (t) => {
  const c = cycle(t, [issueOf(["It ships.", "It looks nice."])]);

  c.start();
  assert.equal(c.move("6", "aligned").code, 3, "not checked yet");

  const check = c.criteria();

  assert.equal(check.code, 3);
  assert.equal(check.data.clear, false);
  assert.deepEqual(
    check.data.flagged.map((f: { n: number }) => f.n),
    [2],
    "the clear criterion passes",
  );
  assert.equal(c.move("6", "aligned").code, 3);

  const accepted = c.criteria("6", [2]);

  assert.equal(accepted.code, 0, JSON.stringify(accepted));
  // With nothing left flagged, accepting a criterion that was never flagged is still refused.
  assert.equal(c.criteria("6", [1]).code, 3, "only a flagged criterion can be accepted");
  assert.match(c.events(), /"event":"criteria-accepted","criteria":\[2\]/);
  assert.equal(c.move("6", "aligned").data.task.state, "aligned");
});

test("a criterion added after a clean light pass keeps the task from aligned, and an accept against an old pass is refused", (t) => {
  const c = cycle(t, [issueOf(["It ships.", "It looks nice."])]);
  const issue = c.mem.store.get("6")!;

  c.start();
  c.criteria();
  issue.body = issue.body.replace("- [ ] It looks nice.", "- [ ] It looks nice.\n- [ ] It is fast.");

  assert.equal(c.criteria("6", [2]).code, 3);
  assert.equal(c.move("6", "aligned").code, 3);
  assert.equal(c.state().state, "new");

  // Run again: the user's accept of #2 stands only once given against this pass.
  c.criteria();
  c.criteria("6", [2, 3]);

  assert.equal(c.move("6", "aligned").code, 0);
});

test("a light pass run again keeps the user's accepts for criteria that did not change, and the judge heeds what it flags", (t) => {
  const c = cycle(t, [issueOf(["It ships.", "It looks nice."])]);
  const issue = c.mem.store.get("6")!;

  c.start();
  c.commit("a.txt", "hello world\n");
  c.criteria();
  c.criteria("6", [2]);
  c.move("6", "aligned", "building", "built");

  assert.deepEqual(c.criteria().data.accepted, [2]);

  issue.body = issue.body.replace("It ships.", "It ships properly.");
  c.criteria();

  const r = c.judge();

  assert.equal(r.code, 3);
  assert.ok(!existsSync(join(c.dir(), "verdict.json")), "the judge did not run");
});

test("an issue someone else wrote is judged only on the criteria the user restated", (t) => {
  const c = cycle(t, [{ ...issueOf(), author: "someone-else" }]);

  c.start();

  const r = c.criteria();

  assert.equal(r.code, 3);
  assert.equal(r.data, undefined, "no light pass ran");
});

test("the agreement is only the user's own comments headed so", () => {
  const issue = {
    id: "6",
    title: "t",
    url: "u",
    state: "open" as const,
    author: "jroe",
    labels: [],
    body: "## Criteria\n- [ ] A.\n- [x] B.",
    comments: [
      { id: "1", author: "other", body: "## Agreement\nTheirs.", createdAt: "" },
      { id: "2", author: "JRoe", body: "## Agreement\nMine.", createdAt: "" },
      { id: "3", author: "jroe", body: "Just a note.", createdAt: "" },
      { id: "4", author: "jroe", body: "## Changes to the agreement\nMore.", createdAt: "" },
    ],
  };

  assert.deepEqual(specOf(issue, "jroe"), {
    criteria: ["A.", "B."],
    agreement: "## Agreement\nMine.\n\n## Changes to the agreement\nMore.",
    byOthers: false,
    changed: [],
  });

  // Someone else's issue: its criteria only as the user restated them in their own agreement.
  const theirs = { ...issue, author: "other" };

  assert.deepEqual(specOf(theirs, "jroe").criteria, []);

  const restated = {
    ...theirs,
    comments: [
      ...theirs.comments,
      { id: "5", author: "jroe", body: "## Agreement\nOk.\n\n## Criteria\n- [ ] A, as I see it.", createdAt: "" },
    ],
  };

  assert.deepEqual(specOf(restated, "jroe").criteria, ["A, as I see it."]);
});

test("the grill skill runs the light pass before it marks a task as aligned, and leaves accepting to the user", () => {
  const grill = readFileSync(join(import.meta.dirname, "..", "skills", "grill", "SKILL.md"), "utf8");
  const pass = grill.indexOf("`lth judge criteria <id>`");

  assert.ok(pass > 0 && pass < grill.indexOf("`lth work move <id> aligned`"));
  assert.match(grill, /Only the user may accept a criterion[^]*--accept <n>/);
});

test("an agreement in Spanish counts, and its criteria restate a task someone else wrote", () => {
  const issue = {
    id: "PD-7",
    title: "t",
    url: "u",
    state: "open" as const,
    author: "other",
    labels: [],
    body: "## Criterios\n- [ ] Lo suyo.",
    comments: [
      { id: "1", author: "jroe", body: "## Acuerdo\nVale.\n\n## Criterios\n- [ ] Se pega la imagen.", createdAt: "" },
      { id: "2", author: "jroe", body: "## Cambios en el acuerdo\nAlgo más.", createdAt: "" },
    ],
  };

  assert.deepEqual(specOf(issue, "jroe"), {
    criteria: ["Se pega la imagen."],
    agreement: "## Acuerdo\nVale.\n\n## Criterios\n- [ ] Se pega la imagen.\n\n## Cambios en el acuerdo\nAlgo más.",
    byOthers: true,
    changed: [],
  });
});
