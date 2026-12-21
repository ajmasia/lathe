import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { approvals, approvalsSetProblem } from "../src/approvals.ts";
import { closeTask } from "../src/deliver-close.ts";
import { readiness } from "../src/doctor.ts";
import type { Tracker } from "../src/contract.ts";
import { ask, call, cycle, issueOf, useHome } from "./harness.ts";
import { makeRepo, tempDir } from "./helpers.ts";

type T = Parameters<typeof cycle>[0];

/** Task 6 in review, its pull request opened by lth; `approvals` set when given, a closing summary written. */
function closing(t: T, setting?: string) {
  const c = cycle(t, [issueOf()]);

  if (setting) c.config("approvals", setting);

  c.ready();

  const { hash } = c.pr().data;

  assert.equal(c.pr({ approve: hash }).code, 0);

  const file = join(c.home, "summary.md");

  writeFileSync(file, "Done in the pull request.\n");

  const merge = () => Object.assign(c.mem.pulls[0]!, { state: "merged" });

  /** `lth work close 6 --summary-file`, through `tracker` and the second review's `reviewer`. */
  const close = (opts: { approve?: string; text?: string } = {}, tracker: Tracker = c.mem.hub, reviewer = ask) => {
    if (opts.text !== undefined) writeFileSync(file, opts.text);

    return call(() => closeTask(c.mem.hub, tracker, "6", { file, approve: opts.approve }, c.repo, c.home, reviewer));
  };

  return { ...c, file, merge, close };
}

test("approvals is all or policy, per repo: any other value, a key under it, or one on this machine is refused when set", () => {
  assert.equal(approvalsSetProblem(false, "approvals", "all"), undefined);
  assert.equal(approvalsSetProblem(false, "approvals", "policy"), undefined);
  assert.ok(approvalsSetProblem(false, "approvals", "some"));
  assert.ok(approvalsSetProblem(false, "approvals", "Policy"));
  assert.ok(approvalsSetProblem(false, "approvals.close", "policy"));
  assert.equal(approvalsSetProblem(false, "tracker.kind", "github"), undefined);
  assert.ok(approvalsSetProblem(true, "approvals", "policy"), "there is no setting on this machine: it would never be read");
  assert.equal(approvalsSetProblem(true, "vault", "notes"), undefined);
});

test("approvals is all when unset, refused when the config holds another value, and doctor shows which", (t) => {
  const c = cycle(t, [issueOf()]);
  const check = () => readiness(c.repo).find((r) => r.name === "approvals");

  assert.equal(approvals(c.repo), "all");
  assert.equal(check()?.ok, true);
  assert.match(check()!.detail, /^all/);

  c.config("approvals", "policy");
  assert.equal(approvals(c.repo), "policy");
  assert.match(check()!.detail, /^policy/);

  c.config("approvals", "sometimes");
  assert.throws(() => approvals(c.repo), /approvals/);
  assert.equal(check()?.ok, false);
});

test("with policy, a merged pull request's closing summary is posted after the scanner without a hash, recorded and reported", (t) => {
  const c = closing(t, "policy");

  c.merge();

  const r = c.close();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.summary, "posted");
  assert.equal(r.data.byPolicy, true);
  assert.match(r.data.summaryUrl, /^https:\/\/github.com\/owner\/repo\/issues\/6#issuecomment-/);
  assert.deepEqual(c.mem.posted, [{ id: "6", body: "Done in the pull request.\n" }]);
  assert.match(c.events(), /"event":"summary-posted".*"policy":true/);
  assert.equal(c.state().state, "done");
  assert.equal(c.close().data.summary, "already", "a second close posts nothing more");
  assert.equal(c.mem.posted.length, 1);

  const other = c.close({ text: "Another summary.\n" });

  assert.equal(other.code, 3, "the policy posts a task's summary once: another one goes through the preview");
  assert.ok(other.data.hash);
  assert.equal(c.mem.posted.length, 1);
});

test("with all, the closing summary of a merged pull request still goes through the preview", (t) => {
  const c = closing(t, "all");

  c.merge();

  const preview = c.close();

  assert.equal(preview.code, 3);
  assert.ok(preview.data.hash);
  assert.deepEqual(c.mem.posted, []);
  assert.equal(c.close({ approve: preview.data.hash }).data.summary, "posted");
  assert.equal(c.mem.posted.length, 1);
});

test("with policy, nothing is posted while the pull request is not merged", (t) => {
  const c = closing(t, "policy");
  const r = c.close();

  assert.equal(r.code, 3);
  assert.deepEqual(c.mem.posted, []);
  assert.equal(c.mem.store.get("6")!.state, "open");
});

test("with policy, a scanner finding stops the summary and a second review's finding sends it through the preview", (t) => {
  const c = closing(t, "policy");

  c.merge();

  const leak = c.close({ text: `Done; see ${join(c.home, "notes.md")}.\n` });

  assert.equal(leak.code, 3);
  assert.equal(leak.data?.hash, undefined, "a scanner finding gives no hash to approve");
  assert.deepEqual(c.mem.posted, []);

  const publicHub: Tracker = { ...c.mem.hub, visibility: () => "public" };
  const flagged = () => JSON.stringify({ findings: ["names an internal project"] });
  const preview = c.close({ text: "Done in the pull request.\n" }, publicHub, flagged);

  assert.equal(preview.code, 3);
  assert.ok(preview.data.hash, "the preview gives its hash");
  assert.deepEqual(preview.data.review.findings, ["names an internal project"]);
  assert.deepEqual(c.mem.posted, []);

  const failed = () => {
    throw new Error("no agent");
  };

  assert.equal(c.close({}, publicHub, failed).code, 3, "a second review that did not run sends it through the preview too");
  assert.deepEqual(c.mem.posted, []);

  const clean = c.close({}, publicHub);

  assert.equal(clean.code, 0, JSON.stringify(clean));
  assert.equal(clean.data.byPolicy, true, "a clean second review lets the policy post it");
  assert.equal(c.mem.posted.length, 1);
});

test("doctor shows approvals as all in a repo with no config yet", (t) => {
  const { env } = useHome(t);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/other.git");
  const check = readiness(repo).find((r) => r.name === "approvals");

  assert.equal(check?.ok, true);
  assert.match(check!.detail, /^all/);
});
