import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkPullRequestText } from "../src/contract.ts";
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
