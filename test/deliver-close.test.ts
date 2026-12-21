import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./helpers.ts";
import { cycle, issueOf } from "./harness.ts";
import { LthError } from "../src/output.ts";
import { BRANCH, SHA, inReview, stackedOpen } from "./harness-deliver.ts";

test("closing a merged task retargets the pull request stacked on it onto its base, and updates that task's base", (t) => {
  const c = stackedOpen(t);
  const r = c.close();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(c.stacked.base, "main", "the forge was asked to retarget it");
  assert.equal(c.state("7").base, "main");
  assert.deepEqual(r.data.stacked, [{ issue: "7", pr: c.stacked.number, from: BRANCH, to: "main", retargeted: "retargeted" }]);
  assert.match(c.events("7"), /"event":"retargeted"/);
});

test("a stacked pull request the forge already retargeted is left as it is, and a task with none stacked on it changes nothing", (t) => {
  const c = stackedOpen(t);

  c.stacked.base = "develop";

  const r = c.close();

  assert.equal(r.data.stacked[0].retargeted, "already");
  assert.equal(c.state("7").base, "develop", "its task's base follows where the forge moved it (C2-1)");

  const alone = inReview(t);

  alone.merge();

  const plain = alone.close();

  assert.equal(plain.code, 0, JSON.stringify(plain));
  assert.deepEqual(plain.data.stacked, []);
});

test("a retarget the forge refuses leaves the stacked task's base on the merged branch, so closing again retries it", (t) => {
  const c = stackedOpen(t);

  c.mem.hub.retarget = () => {
    throw new LthError("gh failed (HTTP 422)", "try again");
  };

  const r = c.close();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.match(r.data.stacked[0].retargeted, /^not retargeted \(gh failed/);
  assert.equal(c.state("7").base, BRANCH, "its base is not moved (C1-2)");
  assert.equal(c.stacked.base, BRANCH);
});

test("a forge failure on one stacked task does not drop the others' report (C2-3, C3-2)", (t) => {
  const c = stackedOpen(t);

  // Task 8 stacked on 6 too, with no pull request yet.
  c.mem.store.set("8", { ...issueOf(), id: "8", title: "More stacked work", url: "https://github.com/owner/repo/issues/8" });
  assert.equal(c.start("8", "6").code, 0);

  const pullRequest = c.mem.hub.pullRequest;

  c.mem.hub.pullRequest = (head) => {
    if (head === c.stacked.head) throw new LthError("gh did not answer", "try again");

    return pullRequest(head);
  };

  const r = c.close();
  const by = Object.fromEntries(r.data.stacked.map((s: { issue: string }) => [s.issue, s]));

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.match(by["7"].retargeted, /^not retargeted \(gh did not answer/);
  assert.equal(c.state("7").base, BRANCH, "its base stays, so closing again retries it");
  assert.equal(by["8"].retargeted, "no open pull request");
  assert.equal(c.state("8").base, "main", "the other is still moved and reported");
});

test("a compare that fails after the move leaves the rebase unknown, and the move reported (C3-1)", (t) => {
  const c = stackedOpen(t);

  c.mem.hub.compare = () => {
    throw new LthError("gh did not answer", "try again");
  };

  const r = c.close();

  assert.equal(r.data.stacked[0].retargeted, "retargeted");
  assert.match(r.data.stacked[0].rebase, /^unknown: gh did not answer/);
  assert.equal(c.state("7").base, "main");
});

test("a stacked branch behind its new base is said to need a rebase, and nothing is forced", (t) => {
  const c = stackedOpen(t);
  const branch = c.state("7").branch;
  const before = git(c.repo, c.env, "rev-parse", branch);

  const compared: string[] = [];
  const compare = c.mem.hub.compare;

  c.mem.bases.main = { baseSha: "a".repeat(40), behindBy: 2 };
  c.mem.hub.compare = (base, head) => (compared.push(head), compare(base, head));

  const r = c.close();
  const said = r.data.stacked[0];

  assert.deepEqual(compared, [c.stacked.headSha], "the forge compares the pull request's head commit, not a branch name (C1-1)");
  assert.equal(said.rebase.behindBy, 2);
  // From the forge's base, fetched, every name quoted (C1-3, S1-1).
  // From the merged pull request's last commit, not the local branch (C2-2).
  assert.equal(said.rebase.command, `git fetch origin 'main' && git rebase --onto 'origin/main' '${c.mem.pulls[0]!.headSha}' '${branch}'`);
  assert.match(said.rebase.detail, /never forced: push it with --force only on the user's yes/);
  assert.equal(git(c.repo, c.env, "rev-parse", branch), before, "the branch is untouched");
});

test("lth work close refuses before the merge, then closes the issue, clears its status and marks the task done, once", (t) => {
  const c = inReview(t);

  assert.equal(c.close().code, 3);
  assert.deepEqual(c.mem.closed, []);

  c.merge();

  const first = c.close();

  assert.equal(first.code, 0, JSON.stringify(first));
  assert.equal(first.data.issue, "closed");
  assert.equal(first.data.task, "done");
  assert.equal(c.mem.store.get("6")!.state, "closed");
  assert.deepEqual(c.mem.statuses.at(-1), { id: "6", status: "" });
  assert.equal(c.state().state, "done");

  const again = c.close();

  assert.equal(again.data.issue, "already");
  assert.equal(again.data.task, "already done");
});

test("a closing summary goes through the preview and is posted once", (t) => {
  const c = inReview(t);
  const file = join(c.home, "summary.md");

  c.merge();
  writeFileSync(file, "Done in the pull request.\n");

  const preview = c.close({ file });

  assert.equal(preview.code, 3);
  assert.match(preview.hint ?? "", /lth work close '6' --summary-file .* --approve/);
  assert.equal(c.mem.store.get("6")!.state, "open");
  assert.deepEqual(c.mem.posted, []);

  const hash = preview.data.hash;

  assert.equal(c.close({ file, approve: hash }).data.summary, "posted");
  assert.equal(c.close({ file, approve: hash }).data.summary, "already");
  assert.deepEqual(c.mem.posted, [{ id: "6", body: "Done in the pull request.\n" }]);
});

test("a task whose pull request was opened and merged outside lth still closes to done", (t) => {
  const c = cycle(t);

  c.built();
  c.push();
  c.mem.pulls.push({
    number: "77",
    url: "u",
    state: "merged",
    head: BRANCH,
    base: "main",
    headSha: SHA,
    title: "t",
    body: "b",
    draft: false,
    assignee: "",
  });

  const r = c.close();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.task, "done");
});

test("a read-only tracker is never asked to close the issue or clear its status; the task still closes and the user is told", (t) => {
  const c = inReview(t);
  const readOnly = {
    ...c.mem.hub,
    readOnly: true,
    closeIssue: () => assert.fail("a read-only tracker was asked to close the issue"),
    setStatus: () => assert.fail("a read-only tracker was asked to change a status"),
  };

  c.merge();

  const r = c.close({}, readOnly);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.match(r.data.issue, /read-only, close it by hand/);
  assert.equal(r.data.status, "not cleared: read-only tracker", "its status is never touched either");
  assert.equal(r.data.task, "done");
});
