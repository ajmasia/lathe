import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import type { Tracker } from "../src/contract.ts";
import { publishIssue } from "../src/publish-issue.ts";
import { subagent } from "../src/subagent.ts";
import { call, issueOf, memHub, useHome } from "./harness.ts";
import { isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

/**
 * In-process: a repo with a GitHub origin, an in-memory tracker of a private repo with issue 6 and the
 * labels type/bug and area/forge, and the agent's stand-in on PATH for the second review.
 */
function setup(t: T) {
  const s = standIns(t);
  const { home, env } = useHome(t, { PATH: `${s.bin}:${process.env.PATH}` });
  const mem = memHub([issueOf()], { labels: ["type/bug", "area/forge"] });
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const body = join(home, "issue.md");
  const events = join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "events.jsonl");

  writeFileSync(body, "## What\nA follow-up.\n");

  const create = (opts: { title?: string; labels?: string[]; approve?: string; tracker?: Tracker } = {}) =>
    call(() =>
      publishIssue(
        opts.tracker ?? mem.hub,
        { title: opts.title ?? "A follow-up", file: body, labels: opts.labels ?? [] },
        opts.approve,
        repo,
        home,
        subagent(claude),
      ),
    );

  return { home, env, repo, mem, body, events, create };
}

test("a label the repo does not have is refused before the preview, naming it", (t) => {
  const { create } = setup(t);
  const r = create({ labels: ["type/bug", "status/nope"] });

  assert.equal(r.code, 3);
  assert.match(r.error ?? "", /status\/nope/);
  assert.doesNotMatch(r.error ?? "", /type\/bug/);
  assert.equal(r.data?.hash, undefined);
});

test("the same approved hash creates nothing new and answers with the issue already created, even if a label is gone since", (t) => {
  const { mem, create } = setup(t);
  const { hash } = create({ labels: ["type/bug"] }).data;

  assert.equal(create({ labels: ["type/bug"], approve: hash }).data.id, "7");

  const gone: Tracker = { ...mem.hub, labels: () => ["area/forge"] };
  const again = create({ labels: ["type/bug"], approve: hash, tracker: gone });

  assert.equal(again.code, 0, JSON.stringify(again));
  assert.equal(again.data.created, false);
  assert.equal(again.data.id, "7");
  assert.equal(mem.store.size, 2, "one issue created, not two");
  assert.equal(create({ labels: ["type/bug"] }).data.exists?.id, "7", "a new preview says it exists");
});

test("a finding or a secret in the title or the body stops it before the preview, naming where, never the value", (t) => {
  const { home, mem, body, create } = setup(t);
  const token = "ghp_" + "a".repeat(36);

  for (const [text, title, where, value] of [
    [`Notes in ${home}/notes.md\n`, "A follow-up", /a home path in the body/, `${home}/notes.md`],
    ["Clean.\n", `See ${home}/x`, /a home path in the title/, `${home}/x`],
    [`token ${token}\n`, "A follow-up", /in the body/, token],
    ["Clean.\n", `uses ${token}`, /in the title/, token],
  ] as const) {
    writeFileSync(body, text);

    const r = create({ title });

    assert.equal(r.code, 3, title);
    assert.match(r.error ?? "", where);
    assert.equal(r.data?.hash, undefined);
    assert.ok(!JSON.stringify(r).includes(value));
  }

  assert.equal(mem.store.size, 1);
});

test("a title, body or labels changed after the preview create nothing", (t) => {
  const { mem, body, create } = setup(t);
  const { hash } = create().data;

  assert.equal(create({ title: "Another title", approve: hash }).code, 3);
  assert.equal(create({ labels: ["type/bug"], approve: hash }).code, 3);
  writeFileSync(body, "Another body.\n");
  assert.equal(create({ approve: hash }).code, 3);
  assert.equal(mem.store.size, 1);
});

test("an issue for a public repo gets the second review in its preview", (t) => {
  const { mem, create } = setup(t);
  const r = create({ tracker: { ...mem.hub, visibility: () => "public" } });

  assert.equal(r.code, 3);
  assert.equal(r.data.review.ran, true);
});

test("a read-only tracker refuses to create, after the preview", (t) => {
  const { mem, create } = setup(t);
  const readOnly: Tracker = { ...mem.hub, readOnly: true };
  const { hash } = create({ tracker: readOnly }).data;
  const r = create({ tracker: readOnly, approve: hash });

  assert.equal(r.code, 1);
  assert.equal(mem.store.size, 1);
});

test("labels the tracker drops on create are said, never reported as applied", (t) => {
  const { mem, create } = setup(t);
  const drops: Tracker = { ...mem.hub, createIssue: (issue) => ({ ...mem.hub.createIssue(issue), labels: [] }) };
  const { hash } = create({ labels: ["type/bug"] }).data;
  const made = create({ labels: ["type/bug"], approve: hash, tracker: drops });

  assert.equal(made.code, 0);
  assert.deepEqual(made.data.labels, []);
  assert.match(made.data.warning ?? "", /without the labels type\/bug/);
});

test("an issue created but not recorded says so, and that approving again would create a second one", (t) => {
  const { home, mem, create } = setup(t);
  const { hash } = create().data;
  const state = join(home, ".local", "state", "lth", "repos", "github.com", "owner");

  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "repo"), "not a folder");

  const r = create({ approve: hash });

  assert.equal(r.code, 0);
  assert.equal(r.data.created, true);
  assert.match(r.data.warning ?? "", /not recorded .* second issue/);
  assert.equal(mem.store.size, 2);
});

test("a label is matched without case, as GitHub names them, and created with the repo's own name", (t) => {
  const { mem, create } = setup(t);
  const { hash } = create({ labels: ["TYPE/Bug"] }).data;
  const made = create({ labels: ["TYPE/Bug"], approve: hash });

  assert.equal(made.code, 0, JSON.stringify(made));
  assert.deepEqual(mem.store.get("7")!.labels, ["type/bug"]);
  assert.equal(made.data.warning, undefined);
});

test("a scanner that fails warns once and logs once, for title and body together", (t) => {
  const { events, create } = setup(t);
  const dir = tempDir(t);

  writeFileSync(join(dir, "gitleaks"), "#!/bin/sh\ncat >/dev/null\nexit 2\n");
  chmodSync(join(dir, "gitleaks"), 0o755);
  process.env.PATH = `${dir}:${process.env.PATH}`;

  const r = create();
  const failed = readFileSync(events, "utf8")
    .split("\n")
    .filter((l) => l.includes("scanner-failed"));

  assert.equal(r.code, 3);
  assert.equal((r.data.warning ?? "").split("the scanner failed").length - 1, 1);
  assert.equal(failed.length, 1);
});

test("an empty body file is named as the issue's body, not a comment", (t) => {
  const { body, create } = setup(t);

  writeFileSync(body, "\n");

  const r = create();

  assert.equal(r.code, 1);
  assert.match(r.hint ?? "", /the issue's body/);
});

const privateRepo = () => ({
  ...ghState(1),
  visibility: { "owner/repo": "private" },
  repoLabels: { "owner/repo": ["type/bug", "area/forge"] },
});

/** Through lth: the fake gh and the stand-in tool adapter on PATH. */
function lthSetup(t: T, state: unknown = privateRepo(), extra: NodeJS.ProcessEnv = {}) {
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
  const { issues, create } = lthSetup(t);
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

test("labels GitHub drops on create are read back as dropped", (t) => {
  const { create } = lthSetup(t, { ...privateRepo(), dropLabels: true });
  const { hash } = create("--label", "type/bug").json.data;
  const made = create("--label", "type/bug", "--approve", hash);

  assert.equal(made.code, 0);
  assert.deepEqual(made.json.data.labels, []);
});

test("a refusal from GitHub keeps its own reason, without saying the issue may exist", (t) => {
  const { create } = lthSetup(t, { ...privateRepo(), refuseCreate: true });
  const { hash } = create().json.data;
  const r = create("--approve", hash);

  assert.equal(r.code, 1);
  assert.doesNotMatch(r.json.hint ?? "", /may have created/);
});

test("an adapter that answers a create outside the contract is told the issue may exist", (t) => {
  const { env, repo, create } = lthSetup(t, privateRepo(), { STANDIN_VISIBILITY: "private", STANDIN_CREATE_BROKEN: "1" });

  lth(repo, env, "config", "set", "tracker", "tool:standin");

  const { hash } = create().json.data;
  const r = create("--approve", hash);

  assert.equal(r.code, 1);
  assert.match(r.json.hint ?? "", /may have created it/);
});

test("lth issue <id> still reads an issue, also one whose id is lowercase letters, and a word that is not an action is refused", (t) => {
  const { env, repo } = lthSetup(t);

  assert.equal(lth(repo, env, "issue", "6").code, 0);
  assert.notEqual(lth(repo, env, "issue", "close").code, 0);

  lth(repo, env, "config", "set", "tracker", "tool:standin");

  const r = lth(repo, { ...env, STANDIN_ID: "abc" }, "issue", "abc");

  assert.equal(r.code, 0, JSON.stringify(r.json));
});
