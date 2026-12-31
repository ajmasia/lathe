import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

function setup(t: T) {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const settings = join(home, ".claude", "settings.json");
  const read = () => JSON.parse(readFileSync(settings, "utf8"));

  return { home, env, repo, settings, read, run: (...args: string[]) => lth(repo, env, ...args) };
}

test("compact.window is a user setting of at least 100000 tokens, refused with the reason otherwise", (t) => {
  const { run } = setup(t);

  const repo = run("config", "set", "compact.window", "400000");

  assert.equal(repo.code, 1);
  assert.match(repo.json.error ?? "", /user setting/);

  for (const bad of ["99999", "lots", "4e5", "-1", "400000.5"]) {
    const r = run("config", "--user", "set", "compact.window", bad);

    assert.equal(r.code, 1, bad);
    assert.match(r.json.error ?? "", /100000/, bad);
  }

  assert.equal(run("config", "--user", "set", "compact.window", "400000").code, 0);

  for (const key of ["compact", "compact.window.x"]) assert.equal(run("config", "--user", "set", key, "1").code, 1, key);
});

test("each settings folder keeps its own record of lathe's window", (t) => {
  const { home, env, repo, settings, read } = setup(t);
  const other = join(home, "other");
  const otherEnv = { ...env, CLAUDE_CONFIG_DIR: other };
  const otherSettings = () => JSON.parse(readFileSync(join(other, "settings.json"), "utf8"));

  mkdirSync(join(home, ".claude"));
  mkdirSync(other);
  writeFileSync(settings, JSON.stringify({}));
  writeFileSync(join(other, "settings.json"), JSON.stringify({ autoCompactWindow: 250000 }));

  lth(repo, env, "config", "--user", "set", "compact.window", "400000");
  lth(repo, env, "install");
  lth(repo, otherEnv, "install");
  assert.equal(read().autoCompactWindow, 400000);
  assert.equal(otherSettings().autoCompactWindow, 400000);

  lth(repo, otherEnv, "uninstall");
  assert.equal(otherSettings().autoCompactWindow, 250000, "the other folder's own value comes back");

  lth(repo, env, "uninstall");
  assert.equal(read().autoCompactWindow, undefined, "and the first folder's record was kept apart");
});

test("install writes the window only when it is set, with a backup, and uninstall takes back only lathe's value", (t) => {
  const { home, settings, read, run } = setup(t);

  mkdirSync(join(home, ".claude"));
  writeFileSync(settings, JSON.stringify({ model: "x" }));

  assert.equal(run("install").code, 0);
  assert.equal(read().autoCompactWindow, undefined, "unset: nothing written");

  run("config", "--user", "set", "compact.window", "400000");

  const installed = run("install");

  assert.equal(installed.code, 0);
  assert.equal(read().autoCompactWindow, 400000);
  assert.equal(JSON.parse(readFileSync(installed.json.data.backup, "utf8")).autoCompactWindow, undefined, "backed up first");

  assert.equal(run("uninstall").code, 0);
  assert.equal(read().autoCompactWindow, undefined, "lathe's own value, unchanged: taken back");
  assert.equal(read().model, "x");

  // A value the user changed after install is theirs: kept.
  run("install");
  writeFileSync(settings, JSON.stringify({ ...read(), autoCompactWindow: 300000 }));
  run("uninstall");
  assert.equal(read().autoCompactWindow, 300000);
});

test("install takes back lathe's window once the setting is unset, and leaves the user's own", (t) => {
  const { home, settings, read, run } = setup(t);

  mkdirSync(join(home, ".claude"));
  writeFileSync(settings, JSON.stringify({ autoCompactWindow: 250000 }));
  run("install");
  assert.equal(read().autoCompactWindow, 250000, "the user's own value stays when the setting is unset");

  run("config", "--user", "set", "compact.window", "400000");
  run("install");
  assert.equal(read().autoCompactWindow, 400000);

  writeFileSync(join(home, ".config", "lathe", "config.yaml"), "");
  run("install");
  assert.equal(read().autoCompactWindow, 250000, "lathe's value goes with the setting, and the user's comes back");

  run("config", "--user", "set", "compact.window", "400000");
  run("install");
  run("uninstall");
  assert.equal(read().autoCompactWindow, 250000, "uninstall puts the user's value back too");
});

test("compact.mid_task and compact.hold_max are refused with the reason when out of range", (t) => {
  const { run } = setup(t);

  assert.equal(run("config", "set", "compact.mid_task", "later").code, 1);
  assert.equal(run("config", "set", "compact.mid_task", "defer").code, 0);
  run("config", "--user", "set", "compact.window", "400000");

  const low = run("config", "set", "compact.hold_max", "400000");

  assert.equal(low.code, 1);
  assert.match(low.json.error ?? "", /above compact.window \(400000\)/);
  assert.equal(run("config", "set", "compact.hold_max", "700000").code, 0);
});
