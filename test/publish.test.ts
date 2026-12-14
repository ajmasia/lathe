import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

type T = Parameters<typeof tempDir>[0];

function setup(t: T) {
  const home = tempDir(t);
  const s = standIns(t);
  const env = withStandIns(isolatedEnv(home), s);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const posted = () => (JSON.parse(readFileSync(s.stateFile, "utf8")) as ReturnType<typeof ghState>).issues["owner/repo#6"].comments;

  return { home, env, repo, posted };
}

test("lth issue gives the issue, its labels and every comment, with what others wrote marked", (t) => {
  const { env, repo } = setup(t);
  const r = lth(repo, env, "issue", "6");

  assert.equal(r.code, 0);
  assert.equal(r.json.data.title, "GitHub on the contract");
  assert.deepEqual(r.json.data.labels, ["type/feature", "area/forge"]);
  assert.equal(r.json.data.comments.length, 150);
  assert.equal(r.json.data.byOthers, true);
  assert.equal(r.json.data.inline, "Ping \uFF20jroe second line");
});

test("lth comment previews the exact text without posting, then posts only that text once approved", (t) => {
  const { home, env, repo, posted } = setup(t);
  const file = join(home, "comment.md");
  const text = "Done in the branch.\n\nNext: the review.\n";

  writeFileSync(file, text);

  const preview = lth(repo, env, "comment", "6", "--body-file", file);

  assert.equal(preview.code, 3);
  assert.equal(preview.json.data.text, text);
  assert.match(preview.json.data.hash, /^[0-9a-f]{64}$/);
  assert.match(preview.json.hint ?? "", /--approve/);
  assert.equal(posted().length, 150);

  const sent = lth(repo, env, "comment", "6", "--body-file", file, "--approve", preview.json.data.hash);

  assert.equal(sent.code, 0);
  assert.match(sent.json.data.url, /issuecomment/);
  assert.equal(posted().at(-1)?.body, text);
});

test("a text changed after its preview is not posted", (t) => {
  const { home, env, repo, posted } = setup(t);
  const file = join(home, "comment.md");

  writeFileSync(file, "first version\n");

  const { hash } = lth(repo, env, "comment", "6", "--body-file", file).json.data;

  writeFileSync(file, "second version\n");

  const r = lth(repo, env, "comment", "6", "--body-file", file, "--approve", hash);

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /changed since its preview/);
  assert.equal(posted().length, 150);
});

test("a comment with a finding is stopped before the preview, naming kind and place, never the value", (t) => {
  const { home, env, repo, posted } = setup(t);
  const file = join(home, "comment.md");

  writeFileSync(file, `See my notes in ${home}/notes.md\n`);

  const r = lth(repo, env, "comment", "6", "--body-file", file);

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /a home path in the comment:1/);
  assert.equal(r.json.data?.text, undefined);
  assert.ok(!JSON.stringify(r.json).includes(`${home}/notes.md`));
  assert.equal(posted().length, 150);
});

test("an approved post is recorded in the repo's event log, with the hash and not the text", (t) => {
  const { home, env, repo } = setup(t);
  const file = join(home, "comment.md");

  writeFileSync(file, "Recorded.\n");

  const { hash } = lth(repo, env, "comment", "6", "--body-file", file).json.data;

  lth(repo, env, "comment", "6", "--body-file", file, "--approve", hash);

  const log = readFileSync(join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "events.jsonl"), "utf8");
  const event = JSON.parse(log.trim().split("\n").at(-1)!);

  assert.equal(event.event, "published");
  assert.equal(event.hash, hash);
  assert.ok(!log.includes("Recorded."));
});

test("lth tools test proves an adapter reads, and that a read-only one cannot write", (t) => {
  const { env, repo, posted } = setup(t);

  const github = lth(repo, env, "tools", "test", "github", "--issue", "6");

  assert.equal(github.code, 0);
  assert.ok(github.json.data.checks.every((c: { ok: boolean }) => c.ok));
  assert.equal(posted().length, 150);

  const readOnly = lth(repo, { ...env, STANDIN_READONLY: "1" }, "tools", "test", "tool:standin", "--issue", "7");

  assert.equal(readOnly.code, 0);
  assert.ok(readOnly.json.data.checks.some((c: { name: string; ok: boolean }) => c.name === "writing fails" && c.ok));

  const broken = lth(repo, { ...env, STANDIN_BROKEN: "1" }, "tools", "test", "tool:standin", "--issue", "7");

  assert.equal(broken.code, 3);
});

test("the repo's config chooses an external tracker", (t) => {
  const { env, repo } = setup(t);

  lth(repo, env, "config", "set", "tracker", "tool:standin");

  const r = lth(repo, env, "issue", "7");

  assert.equal(r.code, 0);
  assert.equal(r.json.data.title, "A stand-in issue");
});

test("an approval holds for the issue and tracker it was previewed for, not another", (t) => {
  const { home, env, repo, posted } = setup(t);
  const file = join(home, "comment.md");

  writeFileSync(file, "For issue 6 only.\n");

  const { hash } = lth(repo, env, "comment", "6", "--body-file", file).json.data;
  const elsewhere = lth(repo, env, "comment", "7", "--body-file", file, "--approve", hash);

  assert.equal(elsewhere.code, 3);
  assert.match(elsewhere.json.error ?? "", /since its preview/);
  assert.equal(posted().length, 150);
});

test("hints quote a file path with spaces", (t) => {
  const { home, env, repo } = setup(t);
  const file = join(home, "my comment.md");

  writeFileSync(file, "Spaced.\n");

  assert.match(lth(repo, env, "comment", "6", "--body-file", file).json.hint ?? "", /--body-file '[^']*my comment\.md'/);
});

test("lth tools test needs an issue to read", (t) => {
  const { env, repo } = setup(t);

  assert.equal(lth(repo, env, "tools", "test", "github").code, 1);
});

test("a post that is made but cannot be recorded still says it was posted", (t) => {
  const { home, env, repo, posted } = setup(t);
  const file = join(home, "comment.md");

  writeFileSync(file, "Posted once.\n");

  const { hash } = lth(repo, env, "comment", "6", "--body-file", file).json.data;
  const state = join(home, ".local", "state");

  mkdirSync(join(state, "lth", "repos", "github.com", "owner"), { recursive: true });
  writeFileSync(join(state, "lth", "repos", "github.com", "owner", "repo"), "not a folder");

  const r = lth(repo, env, "comment", "6", "--body-file", file, "--approve", hash);

  assert.equal(r.code, 0);
  assert.match(r.json.data.warning ?? "", /not recorded/);
  assert.equal(posted().at(-1)?.body, "Posted once.\n");
});

test("an approval holds only in the repo it was previewed in", (t) => {
  const { home, env, repo, posted } = setup(t);
  const other = makeRepo(tempDir(t), env, "git@github.com:owner/other.git");
  const file = join(home, "comment.md");

  writeFileSync(file, "For owner/repo only.\n");

  const preview = lth(repo, env, "comment", "6", "--body-file", file).json.data;

  assert.equal(preview.repo, "github.com/owner/repo");
  assert.equal(lth(other, env, "comment", "6", "--body-file", file, "--approve", preview.hash).code, 3);
  assert.equal(posted().length, 150);
});

test("a post that fails for a known reason keeps that reason's hint", (t) => {
  const { home, env, repo } = setup(t);
  const file = join(home, "comment.md");

  writeFileSync(file, "Logged out.\n");

  const { hash } = lth(repo, env, "comment", "6", "--body-file", file).json.data;
  const state = JSON.parse(readFileSync(env.FAKE_GH_STATE!, "utf8"));

  writeFileSync(env.FAKE_GH_STATE!, JSON.stringify({ ...state, loggedIn: false }));

  assert.match(lth(repo, env, "comment", "6", "--body-file", file, "--approve", hash).json.hint ?? "", /gh auth login/);
});

test("lth help shows that tools test needs an issue", (t) => {
  const { env, repo } = setup(t);
  const tools = lth(repo, env, "help").json.data.commands.find((c: { name: string }) => c.name === "tools");

  assert.match(tools.usage, /--issue <number>/);
  assert.doesNotMatch(tools.usage, /\[--issue/);
});

test("hints quote the issue id too, so an id with shell syntax stays one word", (t) => {
  const { home, env, repo } = setup(t);
  const file = join(home, "comment.md");

  writeFileSync(file, "Odd id.\n");
  lth(repo, env, "config", "set", "tracker", "tool:standin");

  assert.match(lth(repo, env, "comment", "7;echo x", "--body-file", file).json.hint ?? "", /lth comment '7;echo x' --body-file/);
});
