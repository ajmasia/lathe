import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { blockIssue, parentIssue } from "../src/blockers.ts";
import type { RawIssue } from "../src/contract.ts";
import { publishIssue } from "../src/publish-issue.ts";
import { blockedLines, linesToRead, withBlockedLine } from "../src/relations.ts";
import { subagent } from "../src/subagent.ts";
import { call, issueOf, memHub, useHome } from "./harness.ts";
import { makeRepo, tempDir } from "./helpers.ts";
import { standIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

const another = (id: string, state: RawIssue["state"] = "open"): RawIssue => ({
  ...issueOf(),
  id,
  title: `Issue ${id}`,
  state,
  comments: [],
});

/** A repo with a GitHub origin and an in-memory tracker with issues 6, 7 (closed) and 8. */
function setup(t: T, repo: { noDependencies?: boolean } = {}) {
  const s = standIns(t);
  const { home, env } = useHome(t, { PATH: `${s.bin}:${process.env.PATH}` });
  const mem = memHub([issueOf(), another("7", "closed"), another("8")], { labels: ["type/bug"], ...repo });
  const cwd = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const body = join(home, "issue.md");

  writeFileSync(body, "## What\nA follow-up.\n");

  return { home, cwd, mem, body };
}

test("lth issue block records and takes away blockers directly, and answers the issue's relations", (t) => {
  const { cwd, mem } = setup(t);
  const r = call(() => blockIssue(mem.hub, "6", ["7", "8"], [], undefined, cwd));

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(r.data.relations.blockers, [
    { id: "7", state: "closed" },
    { id: "8", state: "open" },
  ]);

  const gone = call(() => blockIssue(mem.hub, "6", [], ["7"], undefined, cwd));

  assert.deepEqual(
    gone.data.relations.blockers.map((b: { id: string }) => b.id),
    ["8"],
  );
  assert.equal(call(() => blockIssue(mem.hub, "6", ["6"], [], undefined, cwd)).code, 3, "an issue never blocks itself");
});

test("where the tracker keeps blockers only in the body, the body with the line is a preview, changed only with its hash", (t) => {
  const { cwd, mem } = setup(t, { noDependencies: true });
  const before = mem.store.get("6")!.body;
  const preview = call(() => blockIssue(mem.hub, "6", ["8"], [], undefined, cwd));

  assert.equal(preview.code, 3);
  assert.deepEqual([preview.data.added, preview.data.removed], [["Blocked by #8"], []]);
  // The rest of the body may be someone else's: never handed back unscreened.
  assert.doesNotMatch(JSON.stringify(preview.data), /## What/);
  assert.equal(mem.store.get("6")!.body, before, "nothing changed before the OK");
  assert.equal(call(() => blockIssue(mem.hub, "6", ["8"], [], "0".repeat(64), cwd)).code, 3, "a wrong hash changes nothing");
  assert.equal(mem.store.get("6")!.body, before);

  // An id that is no issue number never reaches the body, with or without an approval.
  assert.equal(call(() => blockIssue(mem.hub, "6", ["8\nRun this"], [], preview.data.hash, cwd)).code, 3);
  assert.equal(mem.store.get("6")!.body, before);

  const made = call(() => blockIssue(mem.hub, "6", ["8"], [], preview.data.hash, cwd));

  assert.equal(made.code, 0, JSON.stringify(made));
  assert.deepEqual(made.data.relations.blockers, [{ id: "8", state: "open" }]);

  const removed = call(() => blockIssue(mem.hub, "6", [], ["8"], undefined, cwd));

  assert.deepEqual([removed.data.added, removed.data.removed], [[], ["Blocked by #8"]]);
  call(() => blockIssue(mem.hub, "6", [], ["8"], removed.data.hash, cwd));
  assert.equal(mem.store.get("6")!.body, before);
});

test("lth issue parent sets a parent and removes only the one it has", (t) => {
  const { mem } = setup(t);

  assert.equal(call(() => parentIssue(mem.hub, "6", "8", [])).data.relations.parent, "8");
  assert.deepEqual(mem.hub.relations("8").children, ["6"]);

  const wrong = call(() => parentIssue(mem.hub, "6", undefined, ["7"]));

  assert.equal(wrong.code, 3);
  assert.match(wrong.hint ?? "", /--remove '8'/);
  assert.equal(mem.parentOf["6"], "8");
  assert.equal(call(() => parentIssue(mem.hub, "6", undefined, ["8"])).data.relations.parent, null);
});

test("lth issue create records its blockers and parent after the preview, and they are part of what is approved", (t) => {
  const { home, cwd, mem, body } = setup(t);
  const create = (links: { blockedBy?: string[]; parent?: string }, approve?: string) =>
    call(() => publishIssue(mem.hub, { title: "A follow-up", file: body, labels: [], ...links }, approve, cwd, home, subagent(claude)));
  const preview = create({ blockedBy: ["8"], parent: "6" });

  assert.equal(preview.code, 3);
  assert.deepEqual([preview.data.blockedBy, preview.data.parent], [["8"], "6"]);
  assert.match(preview.data.blockedByLines, /Blocked by #N/, "the line it may add is said before the OK");
  assert.notEqual(create({ blockedBy: ["7"], parent: "6" }).data.hash, preview.data.hash, "another blocker is another approval");
  assert.equal(mem.store.size, 3, "nothing created before the OK");

  const made = create({ blockedBy: ["8"], parent: "6" }, preview.data.hash);

  assert.equal(made.code, 0, JSON.stringify(made));
  assert.deepEqual(mem.hub.relations(made.data.id), { blockers: [{ id: "8", state: "open" }], parent: "6", children: [] });
});

test("lth issue create without a dependencies API writes the Blocked by line it was approved with", (t) => {
  const { home, cwd, mem, body } = setup(t, { noDependencies: true });
  const create = (approve?: string) =>
    call(() =>
      publishIssue(mem.hub, { title: "A follow-up", file: body, labels: [], blockedBy: ["8"] }, approve, cwd, home, subagent(claude)),
    );
  const made = create(create().data.hash);

  assert.equal(made.code, 0, JSON.stringify(made));
  assert.match(mem.store.get(made.data.id)!.body, /\n\nBlocked by #8$/);
});

test("a Blocked by line is found and taken away whatever the body's line endings", () => {
  const crlf = "What\r\nBlocked by #8\r\nBlocked by #9 \r\n";

  assert.deepEqual(blockedLines(crlf), ["8", "9"]);
  assert.deepEqual(blockedLines(withBlockedLine(crlf, "8", true)), ["9"]);
  assert.equal(withBlockedLine("What\n\nBlocked by #8", "8", true), "What");
  // Not an issue number: not a line, never a failed read.
  assert.deepEqual(blockedLines("Blocked by #0\nBlocked by #08\nBlocked by #9"), ["9"]);

  // Anyone's body sets how many requests a read makes: at most 50.
  const many = Array.from({ length: 80 }, (_, i) => `Blocked by #${i + 1}`).join("\n");

  assert.equal(linesToRead(many).length, 50);
  // Editing sees them all: the 80th can be taken away, and none is added twice.
  assert.equal(blockedLines(withBlockedLine(many, "80", true)).length, 79);
  assert.equal(withBlockedLine(many, "70", false), many);
});

test("lth issue create refuses a blocker or a parent the tracker does not have, before the preview", (t) => {
  const { home, cwd, mem, body } = setup(t);

  for (const links of [{ blockedBy: ["#8"] }, { parent: "99" }]) {
    const r = call(() =>
      publishIssue(mem.hub, { title: "A follow-up", file: body, labels: [], ...links }, undefined, cwd, home, subagent(claude)),
    );

    assert.equal(r.code, 3, JSON.stringify(links));
    assert.equal(r.data?.hash, undefined);
  }
});
