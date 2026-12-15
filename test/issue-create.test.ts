import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

const privateRepo = () => ({
  ...ghState(1),
  visibility: { "owner/repo": "private" },
  repoLabels: { "owner/repo": ["type/bug", "area/forge"] },
});

function setup(t: T, state: unknown = privateRepo(), extra: NodeJS.ProcessEnv = {}) {
  const home = tempDir(t);
  const s = standIns(t, state);
  const env = withStandIns(isolatedEnv(home), s, extra);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const issues = () =>
    (JSON.parse(readFileSync(s.stateFile, "utf8")) as { issues: Record<string, { title: string; body: string; labels: string[] }> }).issues;
  const body = join(home, "issue.md");

  writeFileSync(body, "## What\nA follow-up.\n");

  const create = (...more: string[]) => lth(repo, env, "issue", "create", "--title", "A follow-up", "--body-file", body, ...more);

  return { home, env, repo, issues, body, create };
}

test("lth issue create previews the exact title, body and labels, creates nothing, then creates exactly that once approved", (t) => {
  const { issues, create } = setup(t);
  const preview = create("--label", "type/bug", "--label", "area/forge");

  assert.equal(preview.code, 3);
  assert.equal(preview.json.data.title, "A follow-up");
  assert.equal(preview.json.data.text, "## What\nA follow-up.\n");
  assert.deepEqual(preview.json.data.labels, ["type/bug", "area/forge"]);
  assert.match(preview.json.data.hash, /^[0-9a-f]{64}$/);
  assert.match(
    preview.json.hint ?? "",
    /lth issue create --title 'A follow-up' --body-file .* --label 'type\/bug' --label 'area\/forge' --approve/,
  );
  assert.equal(Object.keys(issues()).length, 1, "nothing created before the OK");

  const made = create("--label", "type/bug", "--label", "area/forge", "--approve", preview.json.data.hash);

  assert.equal(made.code, 0, JSON.stringify(made.json));
  assert.equal(made.json.data.created, true);
  assert.equal(made.json.data.id, "7");
  assert.match(made.json.data.url, /\/issues\/7$/);
  assert.deepEqual(issues()["owner/repo#7"], {
    ...issues()["owner/repo#7"],
    title: "A follow-up",
    body: "## What\nA follow-up.\n",
    labels: ["type/bug", "area/forge"],
  });
});

test("a label the repo does not have is refused before the preview, naming it", (t) => {
  const { create } = setup(t);
  const r = create("--label", "type/bug", "--label", "status/nope");

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /status\/nope/);
  assert.doesNotMatch(r.json.error ?? "", /type\/bug/);
  assert.equal(r.json.data?.hash, undefined);
});

test("the same approved hash creates nothing new and answers with the issue already created", (t) => {
  const { issues, create } = setup(t);
  const { hash } = create().json.data;

  create("--approve", hash);

  const again = create("--approve", hash);

  assert.equal(again.code, 0);
  assert.equal(again.json.data.created, false);
  assert.equal(again.json.data.id, "7");
  assert.equal(Object.keys(issues()).length, 2, "one issue created, not two");
});

test("a finding in the title or the body stops it before the preview, naming where, never the value", (t) => {
  const { home, body, create, env, repo } = setup(t);

  writeFileSync(body, `Notes in ${home}/notes.md\n`);

  const inBody = create();

  assert.equal(inBody.code, 3);
  assert.match(inBody.json.error ?? "", /a home path in the body/);
  assert.ok(!JSON.stringify(inBody.json).includes(`${home}/notes.md`));

  writeFileSync(body, "Clean.\n");

  const inTitle = lth(repo, env, "issue", "create", "--title", `See ${home}/x`, "--body-file", body);

  assert.match(inTitle.json.error ?? "", /a home path in the title/);
  assert.equal(inTitle.json.data?.hash, undefined);
});

test("a title, body or labels changed after the preview create nothing", (t) => {
  const { issues, body, create } = setup(t);
  const { hash } = create().json.data;

  writeFileSync(body, "Another body.\n");
  assert.equal(create("--approve", hash).code, 3);
  assert.equal(create("--label", "type/bug", "--approve", hash).code, 3);
  assert.equal(Object.keys(issues()).length, 1);
});

test("an issue for a public repo gets the second review in its preview", (t) => {
  const { create } = setup(t, { ...privateRepo(), visibility: { "owner/repo": "public" } });
  const r = create();

  assert.equal(r.code, 3);
  assert.equal(r.json.data.review.ran, true);
});

test("a read-only tracker refuses to create, after the preview", (t) => {
  const { env, repo, body } = setup(t, privateRepo(), { STANDIN_READONLY: "1", STANDIN_VISIBILITY: "private" });

  lth(repo, env, "config", "set", "tracker", "tool:standin");

  const { hash } = lth(repo, env, "issue", "create", "--title", "A follow-up", "--body-file", body).json.data;
  const r = lth(repo, env, "issue", "create", "--title", "A follow-up", "--body-file", body, "--approve", hash);

  assert.equal(r.code, 1);
  assert.match(r.json.error ?? "", /read-only/);
});

test("lth issue <number> still reads an issue, and a word that is not an action is refused", (t) => {
  const { env, repo } = setup(t);

  assert.equal(lth(repo, env, "issue", "6").code, 0);
  assert.equal(lth(repo, env, "issue", "close").code, 1);
});
