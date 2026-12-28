import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Tracker } from "../src/contract.ts";
import { labelsNote, setupLabels } from "../src/labels.ts";
import { LthError } from "../src/output.ts";
import { withoutRelativeXdg } from "../src/paths.ts";
import { branchFor } from "../src/task.ts";
import { clickupTracker } from "../src/trackers/clickup.ts";
import { githubTracker } from "../src/trackers/github.ts";
import { toolTracker } from "../src/trackers/tool.ts";
import { call, memHub } from "./harness.ts";
import { isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { clickupEnv, clickupState, fakeClickUp, ghState, standIns, withStandIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

const clickup = await fakeClickUp();

after(() => clickup.stop());

const ALL = ["type/feature", "type/bug", "type/docs"];

const hubWith = (labels: string[]) => memHub([], { labels }).hub;
const noteOf = (labels: string[]) => labelsNote(() => hubWith(labels));

/** A repo on GitHub with these labels, as the strict fake `gh` holds them. */
function github(t: T, labels: string[]) {
  const s = standIns(t, { ...ghState(0), repoLabels: { "owner/repo": labels } });
  const env = withStandIns(isolatedEnv(tempDir(t)), s);
  const read = (): string[] => JSON.parse(readFileSync(s.stateFile, "utf8")).repoLabels["owner/repo"];

  return { env, read, tracker: githubTracker({ host: "github.com", repo: "owner/repo", env }) };
}

test("doctor's note is fine in a repo with every type label and an area", () => {
  assert.equal(noteOf([...ALL, "area/core"]).ok, true);
  assert.equal(noteOf(["Type/Feature", "TYPE/bug", "type/docs", "Area/core"]).ok, true, "label names have no case");
});

test("doctor's note names exactly the type labels missing, and the command that creates them", () => {
  const note = noteOf(["type/bug", "area/core"]);

  assert.equal(note.ok, false);
  assert.match(note.detail, /type\/feature, type\/docs/);
  assert.doesNotMatch(note.detail, /type\/bug|area\//);
  assert.match(note.detail, /lth setup labels --create/);
});

test("doctor's note says when a repo has no area label, and offers to create none", () => {
  const note = noteOf(ALL);

  assert.equal(note.ok, false);
  assert.match(note.detail, /area\/\*/);
  assert.doesNotMatch(note.detail, /--create/);
});

test("doctor's note says when the tracker cannot be read, whatever the failure, and never throws", () => {
  const failing = (e: Error) => () => ({ ...hubWith([]), labels: () => { throw e; } }); // prettier-ignore

  for (const tracker of [
    failing(new LthError("gh is not logged in", "log in")),
    failing(new SyntaxError("Unexpected end of JSON input")),
    () => { throw new LthError("this repo has no tracker set", "set it"); }, // prettier-ignore
  ]) {
    const note = labelsNote(tracker);

    assert.equal(note.ok, false);
    assert.match(note.detail, /cannot be read/);
  }
});

test("lth setup labels lists what is missing and changes nothing; --create creates exactly that on GitHub, once", (t) => {
  const { tracker, read } = github(t, ["type/bug", "bug"]);
  const listed = call(() => setupLabels(tracker, false));

  assert.equal(listed.code, 0);
  assert.deepEqual(listed.data.missing, ["type/feature", "type/docs"]);
  assert.equal(listed.data.areas, false);
  assert.deepEqual(read(), ["type/bug", "bug"]);

  assert.deepEqual(call(() => setupLabels(tracker, true)).data.created, ["type/feature", "type/docs"]);
  assert.deepEqual(read(), ["type/bug", "bug", "type/feature", "type/docs"]);

  const again = call(() => setupLabels(tracker, true));

  assert.equal(again.code, 0);
  assert.deepEqual(again.data.created, []);
});

test("--create on ClickUp creates the missing ones as tags of the space of the repo's list", (t) => {
  const state = clickupState(0);

  state.spaces!.S1!.tags = ["type/docs", "area/core"];

  const { env, read } = clickupEnv(t, clickup.port, state);
  const tracker = clickupTracker({ workspace: "W1", list: "L1", statuses: {}, env });
  const r = call(() => setupLabels(tracker, true));

  assert.deepEqual(r.data.created, ["type/feature", "type/bug"]);
  assert.equal(r.data.areas, true);
  assert.deepEqual(read().spaces!.S1!.tags, ["type/docs", "area/core", "type/feature", "type/bug"]);
  assert.deepEqual(tracker.labels(), read().spaces!.S1!.tags, "the same adapter sees them at once");
});

test("a tracker that cannot create labels says so, naming them to create by hand", (t) => {
  const tool = (extra: NodeJS.ProcessEnv) => toolTracker("standin", withStandIns(isolatedEnv(tempDir(t)), standIns(t), extra));

  // Read-only, and an adapter written before the operation existed.
  for (const tracker of [tool({ STANDIN_READONLY: "1" }), tool({ STANDIN_NO_CREATE_LABEL: "1" })]) {
    const r = call(() => setupLabels(tracker, true));

    assert.equal(r.ok, false);
    assert.match(r.hint!, /by hand.*type\/feature, type\/bug, type\/docs/);
  }
});

test("a creation that fails midway says what was created and what is left", () => {
  const made: string[] = [];
  const tracker: Tracker = {
    ...hubWith([]),
    createLabel(name) {
      if (made.length === 1) throw new LthError("HTTP 403", "check your rights");

      made.push(name);
    },
  };
  const r = call(() => setupLabels(tracker, true));

  assert.equal(r.ok, false);
  assert.deepEqual(r.data, { tracker: "github", created: ["type/feature"], missing: ["type/bug", "type/docs"] });
});

test("the labels checked are those that give a branch its type, in any case", () => {
  const typeOf = (label: string) => branchFor("1", "x", [label]).split("/")[0];

  assert.deepEqual(ALL.map(typeOf), ["feat", "fix", "docs"]);
  assert.equal(typeOf("Type/Bug"), "fix");
  assert.equal(typeOf("type/constructor"), "chore");
});

test("lth: doctor notes the labels and setup labels creates them; --create belongs to labels only", (t) => {
  const { env, read } = github(t, ["area/core"]);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const note = () => lth(repo, env, "doctor").json.data.notes.find((c: { name: string }) => c.name === "labels");

  assert.equal(note().ok, false);
  assert.equal(lth(repo, env, "setup", "detect", "--create").code, 1);
  assert.deepEqual(read(), ["area/core"]);
  assert.equal(lth(repo, env, "setup", "labels", "--create").code, 0);
  assert.equal(note().ok, true);
});

test("the setup skill proposes the missing labels and creates them only on the user's OK", () => {
  const text = readFileSync(join(import.meta.dirname, "..", "skills", "setup", "SKILL.md"), "utf8").replace(/\s+/g, " ");

  assert.match(text, /`lth setup labels`/);
  assert.match(text, /only (after|on) the user's OK[^.]*`lth setup labels --create`/i);
});

test("gh gets no relative XDG directory: doctor runs it in the repo, where it would write its own files", () => {
  const given = { HOME: "/h", XDG_STATE_HOME: "rels", XDG_CONFIG_HOME: "/h/.config" };

  assert.deepEqual(withoutRelativeXdg(given), { HOME: "/h", XDG_CONFIG_HOME: "/h/.config" });
});
