import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setValue, updateUserConfig } from "../src/config.ts";
import { resumeTask } from "../src/work.ts";
import { call, cycle } from "./harness.ts";
import { lth, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

/** Task 6 in review with its pull request merged, and a scratch vault when asked. */
function merged(t: T, vault: boolean) {
  const c = cycle(t);
  const root = tempDir(t);

  if (vault) {
    updateUserConfig((doc) => setValue(doc, "vault", root));
    c.config("vault.project", "lathe");
  }

  c.ready();

  const { hash } = c.pr().data;

  assert.equal(c.pr({ approve: hash }).code, 0);
  c.mem.pulls[0]!.state = "merged";

  /** Every file under the vault's folder. */
  const files = () => readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());

  return { ...c, root, files };
}

test("closing a task writes one note to the vault with its sections, and says where; a second close does not write it again", (t) => {
  const c = merged(t, true);
  const first = c.close();

  assert.equal(first.code, 0);

  const note = first.data.note.note;

  assert.equal(note, join(c.root, "lathe", "raw", "Features", "6 - GitHub on the contract.md"));
  assert.equal(first.data.note.written, true);

  const text = readFileSync(note, "utf8");

  for (const heading of ["# 6 ", "## Intent", "## Criteria", "## Evidence", "## Judge", "## Review", "## Decisions", "## Links"])
    assert.ok(text.includes(heading), heading);

  assert.match(text, /Pull request: https:\/\/github.com\/owner\/repo\/pull\/100/);
  assert.match(text, /- code: 1 rounds/);
  assert.match(c.events(), /"event":"note-written"/);

  const again = c.close();

  assert.equal(again.data.note.written, false);
  assert.equal(c.files().length, 1);
});

test("without a vault configured, closing writes no note anywhere and says none", (t) => {
  const c = merged(t, false);
  const r = c.close();

  assert.equal(r.code, 0);
  assert.deepEqual(r.data.note, { note: "none" });
  assert.equal(c.files().length, 0);
});

test("a note with a secret in it is not written, and the close still goes through", (t) => {
  const c = merged(t, true);

  writeFileSync(join(c.dir(), "work.md"), `# 6\n\n## Evidence\n\ntoken ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}\n`);

  const r = c.close();

  assert.equal(r.code, 0);
  assert.equal(r.data.note.note, "not written");
  assert.ok(r.data.note.findings.length > 0);
  assert.equal(c.files().length, 0);
});

test("lth resume names the project wiki's index when the vault has one, and nothing without it", (t) => {
  const c = merged(t, true);

  assert.equal(call(() => resumeTask("6", c.repo)).data.wiki, undefined);

  mkdirSync(join(c.root, "lathe", "wiki"), { recursive: true });
  writeFileSync(join(c.root, "lathe", "wiki", "index.md"), "# lathe wiki\n");

  assert.equal(call(() => resumeTask("6", c.repo)).data.wiki, join(c.root, "lathe", "wiki", "index.md"));
});

test("lth config --user keeps this machine's vault apart from any repo", (t) => {
  const c = cycle(t);
  const set = lth(c.repo, c.env, "config", "--user", "set", "vault", "/tmp/vault");

  assert.equal(set.code, 0);
  assert.ok(set.json.data.file.endsWith(join("lth", "config.yaml")));
  assert.equal(lth(c.repo, c.env, "config", "--user", "get", "vault").json.data.value, "/tmp/vault");
  assert.equal(lth(c.repo, c.env, "config", "get", "vault").code, 3, "not in the repo's config");
  assert.ok(!existsSync(join(c.repo, "lth")));
});
