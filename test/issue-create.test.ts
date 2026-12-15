import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  assert.notEqual(lth(repo, env, "issue", "close").code, 0);
});

test("an issue already created answers with it on approval even if a label is gone, and its new preview says it exists", (t) => {
  const state = privateRepo();
  const { create, env, repo, body } = setup(t, state);
  const { hash } = create("--label", "type/bug").json.data;

  create("--label", "type/bug", "--approve", hash);

  const file = JSON.parse(readFileSync(env.FAKE_GH_STATE!, "utf8"));

  file.repoLabels["owner/repo"] = ["area/forge"];
  writeFileSync(env.FAKE_GH_STATE!, JSON.stringify(file));

  const again = create("--label", "type/bug", "--approve", hash);

  assert.equal(again.code, 0, JSON.stringify(again.json));
  assert.equal(again.json.data.created, false);

  writeFileSync(body, "## What\nA follow-up.\n");

  const preview = lth(repo, env, "issue", "create", "--title", "A follow-up", "--body-file", body, "--label", "type/bug");

  assert.equal(preview.json.data.exists?.id, "7");
});

test("labels GitHub drops on create are said, never reported as applied", (t) => {
  const { create, env } = setup(t, { ...privateRepo(), dropLabels: true });
  const { hash } = create("--label", "type/bug").json.data;
  const made = create("--label", "type/bug", "--approve", hash);

  assert.equal(made.code, 0);
  assert.deepEqual(made.json.data.labels, []);
  assert.match(made.json.data.warning ?? "", /without the labels type\/bug/);
  void env;
});

test("a refusal from GitHub keeps its own reason, without saying the issue may exist", (t) => {
  const { create } = setup(t, { ...privateRepo(), refuseCreate: true });
  const { hash } = create().json.data;
  const r = create("--approve", hash);

  assert.equal(r.code, 1);
  assert.doesNotMatch(r.json.hint ?? "", /may have created/);
});

test("an issue id made of lowercase letters still reaches the tracker", (t) => {
  const { env, repo } = setup(t);

  lth(repo, env, "config", "set", "tracker", "tool:standin");

  const r = lth(repo, { ...env, STANDIN_ID: "abc" }, "issue", "abc");

  assert.equal(r.code, 0, JSON.stringify(r.json));
});

test("an issue created but not recorded says so, and that approving again would create a second one", (t) => {
  const { home, issues, create } = setup(t);
  const { hash } = create().json.data;
  const state = join(home, ".local", "state", "lth", "repos", "github.com", "owner");

  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "repo"), "not a folder");

  const r = create("--approve", hash);

  assert.equal(r.code, 0);
  assert.equal(r.json.data.created, true);
  assert.match(r.json.data.warning ?? "", /not recorded .* second issue/);
  assert.equal(Object.keys(issues()).length, 2);
});

test("a secret in the title or the body stops it before the preview, never repeating it", (t) => {
  const { body, create, env, repo } = setup(t);
  const token = "ghp_" + "a".repeat(36);

  writeFileSync(body, `token ${token}\n`);

  const inBody = create();

  assert.equal(inBody.code, 3);
  assert.equal(inBody.json.data?.hash, undefined);
  assert.ok(!JSON.stringify(inBody.json).includes(token));

  writeFileSync(body, "Clean.\n");

  const inTitle = lth(repo, env, "issue", "create", "--title", `uses ${token}`, "--body-file", body);

  assert.equal(inTitle.code, 3);
  assert.match(inTitle.json.error ?? "", /in the title/);
  assert.ok(!JSON.stringify(inTitle.json).includes(token));
});

test("a label is matched without case, as GitHub names them, and created with the repo's own name", (t) => {
  const { issues, create } = setup(t);
  const { hash } = create("--label", "TYPE/Bug").json.data;
  const made = create("--label", "TYPE/Bug", "--approve", hash);

  assert.equal(made.code, 0, JSON.stringify(made.json));
  assert.deepEqual(issues()["owner/repo#7"]!.labels, ["type/bug"]);
  assert.equal(made.json.data.warning, undefined);
});

test("a scanner that fails warns once and logs once, for title and body together", (t) => {
  const { home, env, repo, body } = setup(t);
  const dir = tempDir(t);

  writeFileSync(join(dir, "gitleaks"), "#!/bin/sh\ncat >/dev/null\nexit 2\n");
  chmodSync(join(dir, "gitleaks"), 0o755);

  const r = lth(repo, { ...env, PATH: `${dir}:${env.PATH}` }, "issue", "create", "--title", "A follow-up", "--body-file", body);
  const log = join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "events.jsonl");
  const failed = readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.includes("scanner-failed"));

  assert.equal(r.code, 3);
  assert.equal((r.json.data.warning ?? "").split("the scanner failed").length - 1, 1);
  assert.equal(failed.length, 1);
});

test("an empty body file is named as the issue's body, not a comment", (t) => {
  const { body, create } = setup(t);

  writeFileSync(body, "\n");

  const r = create();

  assert.equal(r.code, 1);
  assert.match(r.json.hint ?? "", /the issue's body/);
});

test("an adapter that answers a create outside the contract is told the issue may exist", (t) => {
  const { env, repo, body } = setup(t, privateRepo(), { STANDIN_VISIBILITY: "private", STANDIN_CREATE_BROKEN: "1" });

  lth(repo, env, "config", "set", "tracker", "tool:standin");

  const { hash } = lth(repo, env, "issue", "create", "--title", "A follow-up", "--body-file", body).json.data;
  const r = lth(repo, env, "issue", "create", "--title", "A follow-up", "--body-file", body, "--approve", hash);

  assert.equal(r.code, 1);
  assert.match(r.json.hint ?? "", /may have created it/);
});
