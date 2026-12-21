import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { taskFiles, writeState } from "../src/task.ts";
import { cycle, issueOf } from "./harness.ts";
import { git } from "./helpers.ts";

/** #165: issue 6 a split parent with children 7 and 8, its task started; no pull request of its own. */
function parent(t: Parameters<typeof cycle>[0]) {
  const child = (id: string) => ({
    ...issueOf(),
    id,
    title: `Child ${id}`,
    url: `https://github.com/owner/repo/issues/${id}`,
    comments: [],
  });
  const c = cycle(t, [issueOf(), child("7"), child("8")]);

  c.mem.hub.setParent("7", "6");
  c.mem.hub.setParent("8", "6");
  assert.equal(c.start("6").code, 0);

  const summary = join(c.home, "summary.md");

  writeFileSync(summary, "Done in its children.\n");

  return { ...c, summary };
}

test("with every child merged, lth work close closes a split parent with no pull request: its summary through the preview, the issue closed, the task done", (t) => {
  const c = parent(t);

  c.mem.hub.closeIssue("7");
  c.mem.hub.closeIssue("8");

  // No merge stands for the user's consent: the summary and its preview are not optional (S1-2).
  const bare = c.close();

  assert.equal(bare.code, 3);
  assert.match(bare.error!, /needs its summary/);
  assert.equal(c.state("6").state, "new");

  const preview = c.close({ file: c.summary });

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.equal(c.state("6").state, "new", "nothing changes before the OK");

  const closed = c.close({ file: c.summary, approve: preview.data.hash });

  assert.equal(closed.code, 0, JSON.stringify(closed));
  assert.equal(closed.data.pr, null);
  assert.deepEqual(closed.data.children, ["7", "8"]);
  assert.equal(closed.data.task, "done");
  assert.equal(c.state("6").state, "done");
  assert.ok(c.mem.closed.includes("6"), "the parent issue is closed");
  assert.match(c.events("6"), /"event":"closed".*"parent":true/);
});

test("a split parent with a child still open is refused, naming it; a child merged through lth work close counts though its issue is open", (t) => {
  const c = parent(t);

  c.mem.hub.closeIssue("7");

  // Named first, before the summary is asked for (C6-1).
  assert.match(c.close().error!, /#8/);

  const refused = c.close({ file: c.summary });

  assert.equal(refused.code, 3);
  assert.match(refused.error!, /#8/);
  assert.deepEqual(refused.data.open, ["8"]);
  assert.equal(c.state("6").state, "new");

  // 8's task closed by lth work close after its merge: merged, its issue still open.
  writeState(c.dir("8"), { ...c.state("6"), issue: "8", branch: "feat/8-child-8", state: "done" });
  appendFileSync(taskFiles(c.dir("8")).events, JSON.stringify({ event: "closed", issue: "already" }) + "\n");

  assert.equal(c.close({ file: c.summary }).code, 3, "now the preview");
  assert.ok(c.close({ file: c.summary }).data.hash);
});

test("a task with commits of its own is never closed as a split parent, though its issue has children (S4-1)", (t) => {
  const c = parent(t);

  c.mem.hub.closeIssue("7");
  c.mem.hub.closeIssue("8");
  c.commit("work.txt", "work\n");

  const refused = c.close({ file: c.summary });

  assert.equal(refused.code, 3);
  assert.match(refused.error!, /1 commit\(s\) of its own/);
  assert.equal(c.state("6").state, "new");
  assert.ok(!c.mem.closed.includes("6"));
});

test("a task pushed and then removed here, its commits only on the forge's copy, is not a split parent either (S5-1)", (t) => {
  const c = parent(t);

  c.mem.hub.closeIssue("7");
  c.mem.hub.closeIssue("8");
  c.commit("work.txt", "work\n");

  const branch = c.state("6").branch;

  git(c.repo, c.env, "update-ref", `refs/remotes/origin/${branch}`, git(c.repo, c.env, "rev-parse", branch));
  git(c.repo, c.env, "switch", "-q", "main");
  git(c.repo, c.env, "branch", "-q", "-D", branch);

  const refused = c.close({ file: c.summary });

  assert.equal(refused.code, 3);
  assert.match(refused.error!, /1 commit\(s\) of its own/);
});
