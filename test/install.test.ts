import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";

const settingsOf = (home: string) => join(home, ".claude", "settings.json");
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

function setup(t: Parameters<typeof tempDir>[0]) {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");

  return { home, env, repo };
}

test("install backs up the settings first, says where, and keeps what was there", (t) => {
  const { home, env, repo } = setup(t);
  const original = { model: "x", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "mine" }] }] } };

  mkdirSync(join(home, ".claude"));
  writeFileSync(settingsOf(home), JSON.stringify(original));

  const r = lth(repo, env, "install");

  assert.equal(r.code, 0);
  assert.equal(r.json.data.changed, true);
  assert.deepEqual(read(r.json.data.backup), original);
  assert.equal(statSync(r.json.data.backup).mode & 0o777, 0o600);

  const settings = read(settingsOf(home));
  const entries = settings.hooks.PreToolUse;

  assert.equal(settings.model, "x");
  assert.equal(entries.length, 2);
  assert.equal(entries[0].hooks[0].command, "mine");
  assert.match(entries[1].hooks[0].command, /hook pre-tool/);
  assert.equal(entries[1].hooks[0].onFailure, "block");
  assert.ok(entries[1].hooks[0].timeout <= 10);
});

test("install twice changes nothing the second time", (t) => {
  const { home, env, repo } = setup(t);

  lth(repo, env, "install");

  const first = readFileSync(settingsOf(home), "utf8");
  const again = lth(repo, env, "install");

  assert.equal(again.json.data.changed, false);
  assert.equal(readFileSync(settingsOf(home), "utf8"), first);
});

test("uninstall leaves the settings as they were before install", (t) => {
  const { home, env, repo } = setup(t);
  const original = { model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "s" }] }] } };

  mkdirSync(join(home, ".claude"));
  writeFileSync(settingsOf(home), JSON.stringify(original));
  lth(repo, env, "install");

  const r = lth(repo, env, "uninstall");

  assert.equal(r.json.data.changed, true);
  assert.ok(existsSync(r.json.data.backup));
  assert.deepEqual(read(settingsOf(home)), original);
});

test("uninstall removes a settings file lathe created", (t) => {
  const { home, env, repo } = setup(t);

  lth(repo, env, "install");
  assert.ok(existsSync(settingsOf(home)));
  lth(repo, env, "uninstall");

  assert.ok(!existsSync(settingsOf(home)));
  assert.equal(lth(repo, env, "uninstall").json.data.changed, false);
});

test("a broken settings file is refused with a hint and left alone", (t) => {
  const { home, env, repo } = setup(t);

  mkdirSync(join(home, ".claude"));
  writeFileSync(settingsOf(home), "{ broken");

  const r = lth(repo, env, "install");

  assert.equal(r.code, 1);
  assert.match(r.json.hint ?? "", /fix the file/);
  assert.equal(readFileSync(settingsOf(home), "utf8"), "{ broken");
});

test("doctor reports the read hook and the network sandbox", (t) => {
  const { home, env, repo } = setup(t);
  const hookCheck = () => lth(repo, env, "doctor").json.data.readiness.find((c: { name: string }) => c.name === "read hook");

  assert.equal(hookCheck().ok, false);
  assert.match(hookCheck().detail, /lth install/);
  lth(repo, env, "install");
  assert.equal(hookCheck().ok, true);

  const sandbox = () => lth(repo, env, "doctor").json.data.notes.find((c: { name: string }) => c.name === "network sandbox");

  assert.equal(sandbox().ok, false);

  const settings = read(settingsOf(home));

  writeFileSync(settingsOf(home), JSON.stringify({ ...settings, sandbox: { enabled: true } }));
  assert.equal(sandbox().ok, true);
});

test("doctor says when the organisation runs only its own hooks", (t) => {
  const { home, env, repo } = setup(t);

  lth(repo, env, "install");
  writeFileSync(join(home, ".claude", "remote-settings.json"), JSON.stringify({ allowManagedHooksOnly: true }));

  const check = lth(repo, env, "doctor").json.data.readiness.find((c: { name: string }) => c.name === "read hook");

  assert.equal(check.ok, false);
  assert.match(check.detail, /managed/);
});

test("only the agent adapters name an agent's tools or files", () => {
  const src = join(import.meta.dirname, "..", "src");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
  const agentWords = /PreToolUse|hookSpecificOutput|\.claude\b|"Read"|"Bash"|"Grep"|"Glob"|CLAUDE_CONFIG_DIR/;

  for (const file of files(src)) {
    if (file.includes(join("src", "agent", "claude.ts"))) continue;

    assert.doesNotMatch(readFileSync(file, "utf8"), agentWords, file);
  }
});
