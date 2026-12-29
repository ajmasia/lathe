import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkPullRequest, checkPullRequestText, checkReviews } from "../src/contract.ts";
import { LthError } from "../src/output.ts";
import { githubTracker } from "../src/trackers/github.ts";
import { toolTracker } from "../src/trackers/tool.ts";
import { isolatedEnv, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

test("github: a pull request's title and description are read and changed exactly, and nothing else of it", (t) => {
  const s = standIns(t, ghState(1));
  const forge = githubTracker({ host: "github.com", repo: "owner/repo", env: withStandIns(isolatedEnv(tempDir(t)), s) });
  const text = { title: "feat(x): `y`", body: 'Closes #6\n\n<b>"quoted"</b> \n' };

  forge.createPullRequest({ title: "x", body: "", head: "feat/1-x", base: "main", draft: true, assignee: "jroe" });

  const before = JSON.parse(readFileSync(s.stateFile, "utf8")).pulls["owner/repo"][0];

  assert.deepEqual(forge.pullRequestText("feat/1-x"), { title: "x", body: "" }, "GitHub gives an empty description as null");
  assert.equal(forge.pullRequestText("feat/other"), undefined);
  assert.equal("body" in forge.pullRequest("feat/1-x")!, false, "what lathe prints of a pull request carries no text by others");

  forge.editPullRequest("100", text);

  assert.deepEqual(forge.pullRequestText("feat/1-x"), text);
  assert.deepEqual(JSON.parse(readFileSync(s.stateFile, "utf8")).pulls["owner/repo"][0], { ...before, ...text });
  assert.throws(() => forge.editPullRequest("999", text), LthError);
});

test("tool: a pull request's text comes from pr.view when it gives both parts; one without pr.edit refuses, naming it", (t) => {
  const tool = (extra: NodeJS.ProcessEnv) => {
    const s = standIns(t, ghState(1));

    return toolTracker("standin", { ...withStandIns(isolatedEnv(tempDir(t)), s), STANDIN_PR: "open", ...extra });
  };

  assert.deepEqual(tool({ STANDIN_PR_TEXT: "1" }).pullRequestText("feat/x"), { title: "feat(x): y", body: "b" });
  assert.equal(tool({}).pullRequestText("feat/x"), undefined);
  assert.equal(checkPullRequestText({ title: "only a title" }), undefined);
  assert.throws(() => checkPullRequestText({ title: "x", body: 7 }), /body is not text/);
  assert.throws(
    () => tool({ STANDIN_NO_EDIT: "1" }).editPullRequest("12", { title: "x", body: "b" }),
    (e: unknown) => e instanceof LthError && /pr\.edit/.test(e.hint),
  );
});

test("github: a draft reads as one and turns ready; each reviewer is asked apart, so one GitHub refuses stops no other", (t) => {
  const s = standIns(t, ghState(1));
  const forge = githubTracker({ host: "github.com", repo: "owner/repo", env: withStandIns(isolatedEnv(tempDir(t)), s) });
  const pull = () => JSON.parse(readFileSync(s.stateFile, "utf8")).pulls["owner/repo"][0];

  forge.createPullRequest({ title: "x", body: "b", head: "feat/1-x", base: "main", draft: true, assignee: "jroe" });
  assert.equal(forge.pullRequest("feat/1-x")!.draft, true);

  forge.markReady("100");
  assert.equal(forge.pullRequest("feat/1-x")!.draft, false);

  assert.deepEqual(forge.requestReviewers("100", ["no-access", "someone-else", "owner/web"]), ["someone-else", "owner/web"]);
  assert.deepEqual(pull().reviewers, ["someone-else", "team:web"]);
  // An enterprise's managed users have an underscore in theirs.
  assert.throws(() => forge.requestReviewers("100", ["ana_acme"]), /only be requested from collaborators/, "asked, and refused by GitHub");
  // A name that is no login or team of the owner is refused before anyone is asked.
  assert.throws(() => forge.requestReviewers("100", ["someone-else", "other/web"]), LthError);
  assert.throws(() => forge.requestReviewers("100", ["../x"]), LthError);
  assert.equal(pull().reviewers.length, 2);
  assert.throws(() => forge.markReady("999"), LthError);
});

test("github: recent reviews are people's on merged pull requests, never the author's own or an app's", (t) => {
  const pull = { title: "x", body: "", head: "h", base: "main", draft: false, sha: "f".repeat(40), state: "closed", assignees: [] };
  const reviews = ["ana", "ana", "bob", "ci[bot]"].map((login) => ({ login, type: login === "ci[bot]" ? "Bot" : "User" }));
  const forge = (state: object) =>
    githubTracker({
      host: "github.com",
      repo: "owner/repo",
      env: withStandIns(isolatedEnv(tempDir(t)), standIns(t, { ...ghState(1), ...state })),
    });
  const pulls = [
    { ...pull, number: 5, merged: true, author: "bob", files: ["src/a.ts"], reviews },
    { ...pull, number: 4, merged: false, author: "bob", files: ["src/a.ts"], reviews },
  ];

  assert.deepEqual(forge({ pulls: { "owner/repo": pulls } }).recentReviews(), [{ number: "5", files: ["src/a.ts"], reviewers: ["ana"] }]);
  assert.equal(forge({}).recentReviews(), undefined, "GitHub refusing the query says nothing");
});

test("contract: a draft and the recent reviews are checked, and an adapter without pr.reviews says nothing", (t) => {
  const pr = { number: "1", url: "u", state: "open", head: "h", base: "main", headSha: "a" };

  assert.equal("draft" in checkPullRequest(pr), false);
  assert.equal(checkPullRequest({ ...pr, draft: true }).draft, true);
  assert.throws(() => checkPullRequest({ ...pr, draft: "yes" }), /draft/);
  assert.throws(() => checkReviews([{ number: "1", files: ["a"], reviewers: [7] }]), /reviewers/);
  assert.throws(() => checkReviews([null]), /number/);

  const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t, ghState(1)), { STANDIN_NO_REVIEWS: "1" });

  assert.equal(toolTracker("standin", env).recentReviews(), undefined);
});

test("github: a request that fails part way still says who was asked; one that fails before anyone is asked is an error", (t) => {
  const s = standIns(t, { ...ghState(1), assignable: { "owner/repo": ["ana", "bob", "cris"] }, failReviewer: "bob" });
  const forge = githubTracker({ host: "github.com", repo: "owner/repo", env: withStandIns(isolatedEnv(tempDir(t)), s) });

  forge.createPullRequest({ title: "x", body: "b", head: "feat/1-x", base: "main", draft: false, assignee: "jroe" });

  const got = forge.requestReviewers("100", ["ana", "bob", "cris"]);

  assert.deepEqual(got, ["ana"]);
  assert.deepEqual(JSON.parse(readFileSync(s.stateFile, "utf8")).pulls["owner/repo"][0].reviewers, got);
  assert.throws(() => forge.requestReviewers("100", ["bob"]), /502/);
});

test("tool: a writable adapter asks reviewers and makes a draft ready, a read-only one refuses both, and each says who reviewed", (t) => {
  const tool = (extra: NodeJS.ProcessEnv = {}) =>
    toolTracker("standin", { ...withStandIns(isolatedEnv(tempDir(t)), standIns(t, ghState(1))), ...extra });
  const writable = tool();
  const readOnly = tool({ STANDIN_READONLY: "1" });

  for (const forge of [writable, readOnly])
    assert.deepEqual(forge.recentReviews(), [{ number: "3", files: ["src/a.ts"], reviewers: ["second"] }]);

  assert.deepEqual(writable.requestReviewers("12", ["second"]), ["second"]);
  assert.doesNotThrow(() => writable.markReady("12"));
  assert.throws(() => readOnly.requestReviewers("12", ["second"]), LthError);
  assert.throws(() => readOnly.markReady("12"), LthError);
});

test("github: a text is rendered as GitHub shows it in the repo, and one GitHub does not render is an error", (t) => {
  const forge = (state: object) =>
    githubTracker({
      host: "github.com",
      repo: "owner/repo",
      env: withStandIns(isolatedEnv(tempDir(t)), standIns(t, { ...ghState(1), ...state })),
    });

  assert.equal(forge({}).renderMarkdown("## Risk\n\na < b\n"), '<h2 dir="auto">Risk</h2>\n<p dir="auto">a &lt; b</p>');
  assert.throws(() => forge({ failRender: true }).renderMarkdown("x"), LthError);
});

test("tool: an adapter has no rendering API, and says so without being asked", (t) => {
  const env = withStandIns(isolatedEnv(tempDir(t)), standIns(t, ghState(1)));

  assert.equal(toolTracker("standin", env).renderMarkdown("## Risk\n"), undefined);
});
