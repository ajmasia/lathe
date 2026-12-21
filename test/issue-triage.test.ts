import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import type { RawIssue, Tracker } from "../src/contract.ts";
import { editIssue, labelIssue, listIssues } from "../src/publish-edit.ts";
import { subagent } from "../src/subagent.ts";
import { call, memHub, useHome, type Answer } from "./harness.ts";
import { isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

const LABELS = ["type/bug", "type/feature", "area/forge"];

const issue = (id: string, extra: Partial<RawIssue> = {}): RawIssue => ({
  id,
  title: `Issue ${id}`,
  url: `https://github.com/owner/repo/issues/${id}`,
  state: "open",
  author: "jroe",
  labels: [],
  body: "",
  comments: [],
  ...extra,
});

/**
 * In-process: a repo with a GitHub origin and an in-memory tracker of a private repo: issue 6 by someone
 * else, 7 a bug, 8 closed; three labels and the milestone v0.1.
 */
function setup(t: T) {
  const { home, env } = useHome(t);
  const mem = memHub(
    [
      issue("6", { author: "someone-else", labels: ["type/feature", "area/forge"] }),
      issue("7", { labels: ["type/bug"] }),
      issue("8", { state: "closed", labels: ["type/bug", "area/forge"] }),
    ],
    { labels: LABELS, milestones: ["v0.1"] },
  );
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const body = join(home, "body.md");

  const list = (state?: string, labels: string[] = []) => call(() => listIssues(mem.hub, state, labels));

  const edit = (change: { title?: string; text?: string; milestone?: string }, approve?: string, tracker: Tracker = mem.hub) => {
    if (change.text !== undefined) writeFileSync(body, change.text);

    return call(() =>
      editIssue(
        tracker,
        "7",
        { title: change.title, file: change.text === undefined ? undefined : body, milestone: change.milestone },
        approve,
        repo,
        home,
        subagent(claude),
      ),
    );
  };

  const label = (add: string[], remove: string[] = [], tracker: Tracker = mem.hub) => call(() => labelIssue(tracker, "7", add, remove));
  const seven = () => mem.store.get("7")!;

  return { home, mem, list, edit, label, seven };
}

const ids = (r: Answer) => (r.data.issues as { id: string }[]).map((i) => i.id);

test("listing gives one line per issue, open by default, and marks titles by others", (t) => {
  const { list } = setup(t);
  const r = list();

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(ids(r), ["7", "6"]);

  const six = r.data.issues.find((i: { id: string }) => i.id === "6");

  assert.equal(six.byOthers, true);
  assert.equal(six.body, undefined);
  assert.deepEqual(Object.keys(six).sort(), ["author", "byOthers", "id", "labels", "state", "title"]);
});

test("listing filters by state and by every label given, matched without case; a label the repo does not have is refused", (t) => {
  const { list } = setup(t);

  assert.deepEqual(ids(list("closed")), ["8"]);
  assert.deepEqual(ids(list("all", ["type/bug"])), ["8", "7"]);
  assert.deepEqual(ids(list("all", ["type/bug", "area/forge"])), ["8"]);
  assert.deepEqual(ids(list(undefined, ["TYPE/Bug"])), ["7"]);
  assert.equal(list("merged").code, 1);

  const bad = list(undefined, ["type/bgu"]);

  assert.equal(bad.code, 3);
  assert.match(bad.error ?? "", /type\/bgu/);
});

test("an edit previews the exact title and body, changes nothing, then changes exactly that once approved", (t) => {
  const { edit, seven } = setup(t);
  const preview = edit({ title: "A clearer title", text: "A clearer body.\n" });

  assert.equal(preview.code, 3);
  assert.equal(preview.data.title, "A clearer title");
  assert.equal(preview.data.text, "A clearer body.\n");
  assert.match(preview.hint ?? "", /lth issue edit '7' --title 'A clearer title' --body-file .* --approve/);
  assert.equal(seven().title, "Issue 7");

  assert.equal(edit({ title: "Another", text: "A clearer body.\n" }, preview.data.hash).code, 3);
  assert.equal(seven().title, "Issue 7", "a different title is not the approved one");

  const made = edit({ title: "A clearer title", text: "A clearer body.\n" }, preview.data.hash);

  assert.equal(made.code, 0, JSON.stringify(made));
  assert.equal(seven().title, "A clearer title");
  assert.equal(seven().body, "A clearer body.\n");
});

test("an edit with a finding stops before the preview, never repeating the value", (t) => {
  const { home, edit } = setup(t);
  const r = edit({ text: `See ${home}/notes.md\n` });

  assert.equal(r.code, 3);
  assert.match(r.error ?? "", /a home path in the body/);
  assert.ok(!JSON.stringify(r).includes(`${home}/notes.md`));
});

test("the milestone is set and cleared directly, and one the repo does not have is refused, naming it", (t) => {
  const { mem, edit } = setup(t);

  assert.equal(edit({ milestone: "v0.1" }).code, 0);
  assert.equal(mem.milestoneOf["7"], "v0.1");
  assert.equal(edit({ milestone: "none" }).code, 0);
  assert.equal(mem.milestoneOf["7"], null);

  const r = edit({ milestone: "v9" });

  assert.equal(r.code, 3);
  assert.match(r.error ?? "", /v9/);
});

test("a milestone with a new text waits for the approval with it, and is part of what is approved", (t) => {
  const { mem, edit } = setup(t);
  const preview = edit({ text: "New body.\n", milestone: "v0.1" });

  assert.equal(preview.code, 3);
  assert.equal(preview.data.milestone, "v0.1");
  assert.equal(mem.milestoneOf["7"], undefined);
  assert.equal(edit({ text: "New body.\n" }, preview.data.hash).code, 3, "without the milestone it is not what was approved");
  assert.equal(edit({ text: "New body.\n", milestone: "v0.1" }, preview.data.hash).code, 0);
  assert.equal(mem.milestoneOf["7"], "v0.1");
});

test("an approved edit whose milestone then fails says the text changed", (t) => {
  const { mem, edit, seven } = setup(t);
  const { hash } = edit({ text: "New body.\n", milestone: "v0.1" }).data;
  const failing: Tracker = {
    ...mem.hub,
    setMilestone: () => {
      throw new Error("GitHub is down");
    },
  };
  const r = edit({ text: "New body.\n", milestone: "v0.1" }, hash, failing);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.match(r.data.warning ?? "", /milestone was not set/);
  assert.equal(seven().body, "New body.\n");
});

test("an edit needs what to change, an approval given with a milestone alone is refused, and an empty body is named", (t) => {
  const { mem, edit } = setup(t);

  assert.equal(edit({}).code, 1);
  assert.equal(edit({ milestone: "v0.1" }, "a".repeat(64)).code, 1);
  assert.equal(mem.milestoneOf["7"], undefined);
  assert.match(edit({ text: "\n" }).hint ?? "", /the issue's body/);
});

test("labels are added and removed under the repo's own name, matched without case; one the repo does not have is refused before any change", (t) => {
  const { label, seven } = setup(t);
  const r = label(["AREA/Forge"], ["Type/Bug"]);

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(r.data.labels, ["area/forge"]);
  assert.deepEqual(seven().labels, ["area/forge"]);

  const bad = label(["type/feature", "status/nope"]);

  assert.equal(bad.code, 3);
  assert.match(bad.error ?? "", /status\/nope/);
  assert.doesNotMatch(bad.error ?? "", /type\/feature/);
  assert.deepEqual(seven().labels, ["area/forge"]);
  assert.equal(label([]).code, 1, "nothing to add or remove");
});

test("a label both added and removed is refused, naming it", (t) => {
  const { label, seven } = setup(t);
  const r = label(["area/forge"], ["AREA/forge"]);

  assert.equal(r.code, 1);
  assert.match(r.error ?? "", /area\/forge/);
  assert.deepEqual(seven().labels, ["type/bug"]);
});

test("a label change the tracker did not make is said, never reported as done", (t) => {
  const { mem, label } = setup(t);
  const r = label([], ["type/bug"], { ...mem.hub, changeLabels: () => ["type/bug"] });

  assert.equal(r.code, 0);
  assert.match(r.data.warning ?? "", /still has type\/bug/);
});

/** Through lth: the fake gh with issue 6 by someone else, 7 a bug, 8 closed and 9 a pull request. */
function lthSetup(t: T) {
  const base = ghState(1);
  const gh = (number: number, extra: Record<string, unknown>) => ({
    number,
    title: `Issue ${number}`,
    state: "open",
    user: "jroe",
    body: "",
    labels: [],
    comments: [],
    ...extra,
  });
  const state = {
    ...base,
    visibility: { "owner/repo": "private" },
    repoLabels: { "owner/repo": LABELS },
    milestones: { "owner/repo": [{ title: "v0.1", number: 1 }] },
    issues: {
      ...base.issues,
      "owner/repo#7": gh(7, { labels: ["type/bug"] }),
      "owner/repo#8": gh(8, { state: "closed", labels: ["type/bug", "area/forge"] }),
      "owner/repo#9": gh(9, { pull: true, title: "A pull request" }),
    },
  };
  const home = tempDir(t);
  const s = standIns(t, state);
  const env = withStandIns(isolatedEnv(home), s);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const issues = () =>
    (
      JSON.parse(readFileSync(s.stateFile, "utf8")) as {
        issues: Record<string, { title: string; labels: string[]; milestone?: number | null }>;
      }
    ).issues;
  const run = (...args: string[]) => lth(repo, env, ...args);

  return { home, issues, run };
}

test("the whole cycle through lth on GitHub: list without pull requests and by state and labels, edit with a milestone, label, block and parent", (t) => {
  const { home, issues, run } = lthSetup(t);
  const listed = (...args: string[]) => run("issue", "list", ...args).json.data.issues.map((i: { id: string }) => i.id);

  assert.deepEqual(listed(), ["7", "6"], "open by default, without the pull request");
  assert.deepEqual(listed("--state", "all", "--label", "type/bug", "--label", "area/forge"), ["8"]);

  const body = join(home, "body.md");

  writeFileSync(body, "A clearer body.\n");

  const edit = ["issue", "edit", "7", "--title", "A clearer title", "--body-file", body, "--milestone", "v0.1"];
  const preview = run(...edit);

  assert.equal(preview.code, 3);
  assert.equal(run(...edit, "--approve", preview.json.data.hash).code, 0);
  assert.equal(issues()["owner/repo#7"]!.title, "A clearer title");
  assert.equal(issues()["owner/repo#7"]!.milestone, 1);
  assert.equal(run("issue", "edit", "7", "--milestone", "none").code, 0);
  assert.equal(issues()["owner/repo#7"]!.milestone, null);

  const labelled = run("issue", "label", "7", "--add", "area/forge", "--remove", "type/bug");

  assert.equal(labelled.code, 0, JSON.stringify(labelled.json));
  assert.deepEqual(issues()["owner/repo#7"]!.labels, ["area/forge"]);

  assert.equal(run("issue", "block", "7", "--by", "6").code, 0);
  assert.equal(run("issue", "parent", "7", "--to", "6").code, 0);
  assert.deepEqual(run("issue", "7").json.data.relations, { blockers: [{ id: "6", state: "open" }], parent: "6", children: [] });
});

test("an option of another issue action is refused, naming it, never silently dropped; edit and label need an issue", (t) => {
  const { home, run } = lthSetup(t);
  const body = join(home, "body.md");

  writeFileSync(body, "x\n");

  for (const [args, option] of [
    [["issue", "create", "--title", "T", "--body-file", body, "--milestone", "v0.1"], "--milestone"],
    [["issue", "edit", "7", "--title", "T", "--label", "type/bug"], "--label"],
    [["issue", "edit", "7", "--title", "T", "--add", "type/bug"], "--add"],
    [["issue", "list", "--milestone", "v0.1"], "--milestone"],
    [["issue", "label", "7", "--add", "type/bug", "--title", "T"], "--title"],
    [["issue", "block", "7", "--by", "6", "--to", "8"], "--to"],
    [["issue", "parent", "7", "--to", "6", "--by", "8"], "--by"],
    // An action name that is an object's own key is an issue id, never a crash.
    [["issue", "constructor", "--state", "open"], "--state"],
  ] as const) {
    const r = run(...args);

    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.json.error ?? "", new RegExp(option));
  }

  assert.equal(run("issue", "edit").code, 1);
  assert.equal(run("issue", "label").code, 1);
});

test("lth help says every issue action", (t) => {
  const { run } = lthSetup(t);
  const issue = (run("help").json.data.commands as { name: string; summary: string }[]).find((c) => c.name === "issue")!;

  for (const word of ["list", "edit", "label", "milestone", "block", "parent"]) assert.match(issue.summary, new RegExp(word));
});
