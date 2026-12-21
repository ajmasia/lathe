import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import type { Tracker } from "../src/contract.ts";
import { assignIssue, editIssue } from "../src/publish-edit.ts";
import { hashOf, mentionsInText, resolvePeople } from "../src/publish.ts";
import { publishComment } from "../src/publish-comment.ts";
import { publishIssue } from "../src/publish-issue.ts";
import { subagent } from "../src/subagent.ts";
import { call, memHub, useHome } from "./harness.ts";
import { makeRepo, tempDir } from "./helpers.ts";
import { standIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

/** An in-memory private GitHub with jroe (the user), someone-else and two members called Ana. */
function setup(t: T, change: Partial<Tracker> = {}) {
  const s = standIns(t);
  const { home, env } = useHome(t, { PATH: `${s.bin}:${process.env.PATH}` });
  const mem = memHub();

  mem.people.push(
    { id: "ana1", name: "Ana Pérez", email: "ana@example.invalid", label: "ana1" },
    { id: "ana2", name: "Ana Pérez", email: "ana.p@example.invalid", label: "ana2" },
  );

  const hub: Tracker = { ...mem.hub, ...change };
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");

  const file = (text: string) => {
    const path = join(home, "body.md");

    writeFileSync(path, text);

    return path;
  };

  const comment = (text: string, mention: string[], approve?: string) =>
    call(() => publishComment(hub, "6", file(text), approve, repo, home, subagent(claude), mention));

  return { mem, hub, repo, home, file, comment };
}

test("a person is found by id, name, email or label without case, @ or me; one per person however often named", (t) => {
  const { hub } = setup(t);

  assert.deepEqual(
    resolvePeople(hub, ["ANA@example.invalid", "@ana2", "someone-else", "me", "jroe"]).map((p) => p.id),
    ["ana1", "ana2", "someone-else", "jroe"],
  );
});

test("nobody by that name, or a name of two people, is refused naming it, and the candidates by label", (t) => {
  const { hub } = setup(t);

  assert.throws(
    () => resolvePeople(hub, ["ghost"]),
    (e: unknown) => e instanceof Error && /nobody here is ghost/.test(e.message),
  );
  assert.throws(
    () => resolvePeople(hub, ["ana pérez"]),
    (e: unknown) => e instanceof Error && /ana pérez is more than one person: ana1, ana2/.test(e.message),
  );
});

test("a comment notifies exactly the people named: the preview lists them, they are in the hash, and only they reach the tracker", (t) => {
  const { mem, comment } = setup(t);
  const plain = comment("Done.\n", []);
  const preview = comment("Done.\n", ["ana@example.invalid"]);

  assert.equal(preview.code, 3);
  assert.deepEqual(preview.data.notifies, ["ana1"]);
  assert.notEqual(preview.data.hash, plain.data.hash, "who is notified is part of what is approved");
  assert.match(preview.hint ?? "", /--mention 'ana@example.invalid' --approve/);

  // The text's approval does not post it with a mention the user did not see.
  assert.equal(comment("Done.\n", ["ana@example.invalid"], plain.data.hash).code, 3);
  assert.deepEqual(mem.posted, []);

  assert.equal(comment("Done.\n", ["ana@example.invalid"], preview.data.hash).code, 0);
  assert.deepEqual(mem.posted, [{ id: "6", body: "Done.\n", mentions: ["ana1"] }]);
});

test("someone unknown stops the comment before its preview, and nothing is posted", (t) => {
  const { mem, comment } = setup(t);
  const r = comment("Done.\n", ["ghost"]);

  assert.equal(r.code, 3);
  assert.match(r.error ?? "", /nobody here is ghost/);
  assert.deepEqual(mem.posted, []);
});

test("where an @login in the text notifies (GitHub), the preview lists every one; where it is only text, none", (t) => {
  const text = "Thanks @someone-else and @org/team; mail me at a@b.example.\n";

  assert.deepEqual(mentionsInText(text), ["@someone-else", "@org/team"]);
  assert.deepEqual(setup(t).comment(text, []).data.mentionedInText, ["@someone-else", "@org/team"]);
  // Listing too many is the safe side: emphasis, a stray backtick or @@ may still notify, and code is listed too.
  assert.deepEqual(mentionsInText("_@alice_ **@bob** `@carol and @@dave, `@code`"), ["@alice", "@bob", "@carol", "@dave", "@code"]);
  assert.equal(setup(t, { textMentions: false }).comment(text, []).data.mentionedInText, undefined);
});

test("an issue is created with its assignees in the preview and the hash, and assigned by id", (t) => {
  const { mem, hub, repo, home, file } = setup(t);
  const create = (assignees: string[], approve?: string) =>
    call(() => publishIssue(hub, { title: "Crop", file: file("Body\n"), labels: [], assignees }, approve, repo, home, subagent(claude)));
  const bare = create([]);
  const preview = create(["me"]);

  assert.deepEqual(preview.data.assignees, ["jroe"]);
  assert.notEqual(preview.data.hash, bare.data.hash);
  assert.match(preview.hint ?? "", /--assignee 'me' --approve/);

  const made = create(["me"], preview.data.hash);

  assert.equal(made.code, 0, JSON.stringify(made));
  assert.deepEqual(mem.assignees[made.data.id], ["jroe"]);
});

test("assigning changes the assignees directly; someone unknown, or added and removed at once, changes nothing", (t) => {
  const { mem, hub } = setup(t);

  assert.deepEqual(call(() => assignIssue(hub, "6", ["me", "ana2"], [])).data.assignees, ["jroe", "ana2"]);
  assert.deepEqual(call(() => assignIssue(hub, "6", [], ["ana.p@example.invalid"])).data.assignees, ["jroe"]);

  assert.equal(call(() => assignIssue(hub, "6", ["ghost"], [])).code, 3);
  assert.match(call(() => assignIssue(hub, "6", ["me"], ["jroe"])).error ?? "", /both added and removed/);
  assert.deepEqual(mem.assignees["6"], ["jroe"]);
});

test("someone the tracker does not assign, without failing, is said in a warning", (t) => {
  const { hub } = setup(t, { assign: () => [] });

  assert.match(call(() => assignIssue(hub, "6", ["ana1"], [])).data.warning, /ana1 is not assigned after adding/);
});

test("a read-only tracker refuses to assign", (t) => {
  const { hub } = setup(t, { readOnly: true });

  assert.match(call(() => assignIssue(hub, "6", ["me"], [])).error ?? "", /read-only/);
});

test("an approved text that spells a mention in it does not post with that mention, nor create with that assignee", (t) => {
  const { mem, hub, repo, home, file, comment } = setup(t);

  for (const spelled of ["Done.\n\0mentions\0ana1", JSON.stringify({ text: "Done.\n", mentions: ["ana1"] })]) {
    assert.equal(comment("Done.\n", ["ana1"], comment(spelled, []).data.hash).code, 3);
  }

  assert.deepEqual(mem.posted, []);

  const create = (body: string, assignees: string[], approve?: string) =>
    call(() => publishIssue(hub, { title: "Crop", file: file(body), labels: [], assignees }, approve, repo, home, subagent(claude)));

  for (const spelled of ["Body\n\0assignees\0jroe", JSON.stringify({ title: "Crop", labels: [], text: "Body\n", assignees: ["jroe"] })]) {
    assert.equal(create("Body\n", ["me"], create(spelled, []).data.hash).code, 3);
  }

  assert.deepEqual(mem.assignees, {});
});

test("an empty name, or only an @, names nobody and is refused, never matched to anyone", (t) => {
  const { hub } = setup(t);

  for (const empty of ["@", "  ", ""]) assert.throws(() => resolvePeople(hub, [empty]), /names nobody/);
});

test("someone the tracker does not assign on creation, without failing, is said in a warning and left out of the answer", (t) => {
  const { hub: base, repo, home, file } = setup(t);
  const hub: Tracker = { ...base, createIssue: (i) => ({ ...base.createIssue(i), assignees: [] }) };
  const create = (approve?: string) =>
    call(() =>
      publishIssue(hub, { title: "Crop", file: file("Body\n"), labels: [], assignees: ["me"] }, approve, repo, home, subagent(claude)),
    );
  const made = create(create().data.hash);

  assert.equal(made.code, 0, JSON.stringify(made));
  assert.deepEqual(made.data.assignees, []);
  assert.match(made.data.warning, /created without the assignees jroe/);
});

test("an issue's body on GitHub lists its @logins in the create and edit previews too", (t) => {
  const { hub, repo, home, file } = setup(t);
  const created = call(() =>
    publishIssue(hub, { title: "Crop", file: file("cc @someone-else\n"), labels: [] }, undefined, repo, home, subagent(claude)),
  );
  const edited = call(() => editIssue(hub, "6", { file: file("cc @jroe\n") }, undefined, repo, home, subagent(claude)));

  assert.deepEqual(created.data.mentionedInText, ["@someone-else"]);
  assert.deepEqual(edited.data.mentionedInText, ["@jroe"]);
});

test("an issue created with nobody assigned keeps the hash it had, so one created before is still found", (t) => {
  const { hub, repo, home, file } = setup(t);
  const r = call(() => publishIssue(hub, { title: "Crop", file: file("Body\n"), labels: [] }, undefined, repo, home, subagent(claude)));

  assert.equal(r.data.hash, hashOf("github", "github.com/owner/repo", "new", "Crop\0\0Body\n"));
});
