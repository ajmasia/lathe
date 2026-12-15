import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

interface Issue {
  number: number;
  title: string;
  state: string;
  user: string;
  body: string;
  labels: string[];
  comments: unknown[];
  milestone?: number | null;
  pull?: boolean;
}

function state() {
  const base = ghState(1);
  const issue = (number: number, extra: Partial<Issue>): Issue => ({
    number,
    title: `Issue ${number}`,
    state: "open",
    user: "jroe",
    body: "",
    labels: [],
    comments: [],
    ...extra,
  });

  return {
    ...base,
    visibility: { "owner/repo": "private" },
    repoLabels: { "owner/repo": ["type/bug", "type/feature", "area/forge"] },
    milestones: { "owner/repo": [{ title: "v0.1", number: 1 }] },
    issues: {
      ...base.issues,
      "owner/repo#7": issue(7, { labels: ["type/bug"] }),
      "owner/repo#8": issue(8, { state: "closed", labels: ["type/bug", "area/forge"] }),
      "owner/repo#9": issue(9, { pull: true, title: "A pull request" }),
    },
  };
}

function setup(t: T) {
  const home = tempDir(t);
  const s = standIns(t, state());
  const env = withStandIns(isolatedEnv(home), s);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const issues = () => (JSON.parse(readFileSync(s.stateFile, "utf8")) as { issues: Record<string, Issue> }).issues;
  const run = (...args: string[]) => lth(repo, env, ...args);

  return { home, issues, run, stateFile: s.stateFile };
}

test("lth issue list gives one line per issue, open by default, without pull requests, and marks titles by others", (t) => {
  const { run } = setup(t);
  const r = run("issue", "list");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.deepEqual(
    r.json.data.issues.map((i: { id: string }) => i.id),
    ["7", "6"],
  );

  const six = r.json.data.issues.find((i: { id: string }) => i.id === "6");

  assert.equal(six.byOthers, true);
  assert.equal(six.body, undefined);
  assert.deepEqual(Object.keys(six).sort(), ["author", "byOthers", "id", "labels", "state", "title"]);
});

test("lth issue list filters by state and by every label given", (t) => {
  const { run } = setup(t);
  const ids = (...args: string[]) => run("issue", "list", ...args).json.data.issues.map((i: { id: string }) => i.id);

  assert.deepEqual(ids("--state", "closed"), ["8"]);
  assert.deepEqual(ids("--state", "all", "--label", "type/bug"), ["8", "7"]);
  assert.deepEqual(ids("--state", "all", "--label", "type/bug", "--label", "area/forge"), ["8"]);
  assert.equal(run("issue", "list", "--state", "merged").code, 1);
});

test("lth issue edit previews the exact title and body, changes nothing, then changes exactly that once approved", (t) => {
  const { home, issues, run } = setup(t);
  const body = join(home, "body.md");

  writeFileSync(body, "A clearer body.\n");

  const preview = run("issue", "edit", "7", "--title", "A clearer title", "--body-file", body);

  assert.equal(preview.code, 3);
  assert.equal(preview.json.data.title, "A clearer title");
  assert.equal(preview.json.data.text, "A clearer body.\n");
  assert.match(preview.json.hint ?? "", /lth issue edit '7' --title 'A clearer title' --body-file .* --approve/);
  assert.equal(issues()["owner/repo#7"]!.title, "Issue 7");

  assert.equal(run("issue", "edit", "7", "--title", "Another", "--body-file", body, "--approve", preview.json.data.hash).code, 3);
  assert.equal(issues()["owner/repo#7"]!.title, "Issue 7", "a different title is not the approved one");

  const done = run("issue", "edit", "7", "--title", "A clearer title", "--body-file", body, "--approve", preview.json.data.hash);

  assert.equal(done.code, 0, JSON.stringify(done.json));
  assert.equal(issues()["owner/repo#7"]!.title, "A clearer title");
  assert.equal(issues()["owner/repo#7"]!.body, "A clearer body.\n");
});

test("an edit with a finding stops before the preview, never repeating the value", (t) => {
  const { home, run } = setup(t);
  const body = join(home, "body.md");

  writeFileSync(body, `See ${home}/notes.md\n`);

  const r = run("issue", "edit", "7", "--body-file", body);

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /a home path in the body/);
  assert.ok(!JSON.stringify(r.json).includes(`${home}/notes.md`));
});

test("the milestone is set and cleared directly, and one the repo does not have is refused, naming it", (t) => {
  const { issues, run } = setup(t);

  assert.equal(run("issue", "edit", "7", "--milestone", "v0.1").code, 0);
  assert.equal(issues()["owner/repo#7"]!.milestone, 1);
  assert.equal(run("issue", "edit", "7", "--milestone", "none").code, 0);
  assert.equal(issues()["owner/repo#7"]!.milestone, null);

  const r = run("issue", "edit", "7", "--milestone", "v9");

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /v9/);
});

test("a milestone with a new text waits for the approval with it, and is part of what is approved", (t) => {
  const { home, issues, run } = setup(t);
  const body = join(home, "body.md");

  writeFileSync(body, "New body.\n");

  const preview = run("issue", "edit", "7", "--body-file", body, "--milestone", "v0.1");

  assert.equal(preview.code, 3);
  assert.equal(preview.json.data.milestone, "v0.1");
  assert.equal(issues()["owner/repo#7"]!.milestone, undefined);
  assert.equal(
    run("issue", "edit", "7", "--body-file", body, "--approve", preview.json.data.hash).code,
    3,
    "without the milestone it is not what was approved",
  );
  assert.equal(run("issue", "edit", "7", "--body-file", body, "--milestone", "v0.1", "--approve", preview.json.data.hash).code, 0);
  assert.equal(issues()["owner/repo#7"]!.milestone, 1);
});

test("lth issue label adds and removes labels, and a label the repo does not have is refused before any change, naming it", (t) => {
  const { issues, run } = setup(t);
  const r = run("issue", "label", "7", "--add", "area/forge", "--remove", "type/bug");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.deepEqual(r.json.data.labels, ["area/forge"]);
  assert.deepEqual(issues()["owner/repo#7"]!.labels, ["area/forge"]);

  const bad = run("issue", "label", "7", "--add", "type/feature", "--add", "status/nope");

  assert.equal(bad.code, 3);
  assert.match(bad.json.error ?? "", /status\/nope/);
  assert.doesNotMatch(bad.json.error ?? "", /type\/feature/);
  assert.deepEqual(issues()["owner/repo#7"]!.labels, ["area/forge"]);
  assert.equal(run("issue", "label", "7").code, 1, "nothing to add or remove");
});

test("edit and label need what to change", (t) => {
  const { run } = setup(t);

  assert.equal(run("issue", "edit", "7").code, 1);
  assert.equal(run("issue", "edit").code, 1);
  assert.equal(run("issue", "label").code, 1);
});

test("labels match without case and change under the repo's own name", (t) => {
  const { issues, run } = setup(t);
  const r = run("issue", "label", "7", "--add", "AREA/Forge", "--remove", "Type/Bug");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.deepEqual(issues()["owner/repo#7"]!.labels, ["area/forge"]);
});

test("an option of another issue action is refused, naming it, never silently dropped", (t) => {
  const { home, run } = setup(t);
  const body = join(home, "body.md");

  writeFileSync(body, "x\n");

  for (const [args, option] of [
    [["issue", "create", "--title", "T", "--body-file", body, "--milestone", "v0.1"], "--milestone"],
    [["issue", "edit", "7", "--title", "T", "--label", "type/bug"], "--label"],
    [["issue", "edit", "7", "--title", "T", "--add", "type/bug"], "--add"],
    [["issue", "list", "--milestone", "v0.1"], "--milestone"],
    [["issue", "label", "7", "--add", "type/bug", "--title", "T"], "--title"],
  ] as const) {
    const r = run(...args);

    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.json.error ?? "", new RegExp(option));
  }
});

test("a label both added and removed is refused, naming it", (t) => {
  const { issues, run } = setup(t);
  const r = run("issue", "label", "7", "--add", "area/forge", "--remove", "AREA/forge");

  assert.equal(r.code, 1);
  assert.match(r.json.error ?? "", /area\/forge/);
  assert.deepEqual(issues()["owner/repo#7"]!.labels, ["type/bug"]);
});

test("a list filter by a label the repo does not have is refused, and one in another case finds it", (t) => {
  const { run } = setup(t);
  const bad = run("issue", "list", "--label", "type/bgu");

  assert.equal(bad.code, 3);
  assert.match(bad.json.error ?? "", /type\/bgu/);
  assert.deepEqual(
    run("issue", "list", "--label", "TYPE/Bug").json.data.issues.map((i: { id: string }) => i.id),
    ["7"],
  );
});

test("lth help says every issue action", (t) => {
  const { run } = setup(t);
  const issue = (run("help").json.data.commands as { name: string; summary: string }[]).find((c) => c.name === "issue")!;

  for (const word of ["list", "edit", "label", "milestone"]) assert.match(issue.summary, new RegExp(word));
});

test("an approved edit whose milestone then fails says the text changed, and records it", (t) => {
  const { home, issues, run, stateFile } = setup(t);
  const body = join(home, "body.md");

  writeFileSync(body, "New body.\n");

  const { hash } = run("issue", "edit", "7", "--body-file", body, "--milestone", "v0.1").json.data;
  const s = JSON.parse(readFileSync(stateFile, "utf8"));

  s.failMilestone = true;
  writeFileSync(stateFile, JSON.stringify(s));

  const r = run("issue", "edit", "7", "--body-file", body, "--milestone", "v0.1", "--approve", hash);

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.match(r.json.data.warning ?? "", /milestone was not set/);
  assert.equal(issues()["owner/repo#7"]!.body, "New body.\n");
});

test("an action name that is an object's own key is an issue id, never a crash", (t) => {
  const { run } = setup(t);
  const r = run("issue", "constructor", "--state", "open");

  assert.equal(r.code, 1);
  assert.match(r.json.error ?? "", /--state/);
});

test("a label change the tracker did not make is said, never reported as done", (t) => {
  const { run, stateFile } = setup(t);
  const s = JSON.parse(readFileSync(stateFile, "utf8"));

  s.ignoreLabelRemoval = true;
  writeFileSync(stateFile, JSON.stringify(s));

  const r = run("issue", "label", "7", "--remove", "type/bug");

  assert.equal(r.code, 0);
  assert.match(r.json.data.warning ?? "", /still has type\/bug/);
});

test("an approval given with a milestone alone is refused: there is no text to approve", (t) => {
  const { issues, run } = setup(t);
  const r = run("issue", "edit", "7", "--milestone", "v0.1", "--approve", "a".repeat(64));

  assert.equal(r.code, 1);
  assert.match(r.json.error ?? "", /--approve/);
  assert.equal(issues()["owner/repo#7"]!.milestone, undefined);
});

test("an empty body file for an edit is named as the issue's body", (t) => {
  const { home, run } = setup(t);
  const body = join(home, "body.md");

  writeFileSync(body, "\n");
  assert.match(run("issue", "edit", "7", "--body-file", body).json.hint ?? "", /the issue's body/);
});
