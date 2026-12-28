import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { launcherNote } from "../src/launcher.ts";
import { install, latheRoot, runtimeNote, uninstall } from "../src/runtime.ts";
import { useHome, withEnv } from "./harness.ts";
import { git, lth, makeRepo, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

/** A throwaway home whose PATH holds only what lathe needs, with or without `~/.local/bin`. */
function setup(t: T, onPath = true) {
  const { home, env: base } = useHome(t);
  const bin = join(home, ".local", "bin");
  const system = (base.PATH ?? "").split(delimiter).filter((dir) => dir && !existsSync(join(dir, "lth")));
  const env = { ...base, PATH: [...(onPath ? [bin] : []), ...system].join(delimiter) };
  const file = join(bin, "lth");

  /** Puts something that is not lathe's where the launcher would go, or at `at`. */
  const foreign = (at = file) => {
    mkdirSync(join(at, ".."), { recursive: true });
    writeFileSync(at, "#!/bin/sh\necho someone else\n");
    chmodSync(at, 0o755);
  };

  return { home, env, bin, file, foreign, run: <R>(fn: () => R) => withEnv(env, fn) };
}

test("the installed lth runs the stable copy: found on PATH, it answers, says so in doctor, and uninstalls itself", (t) => {
  const { home, env, file } = setup(t);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const installed = lth(repo, env, "install");

  assert.equal(installed.code, 0);
  assert.equal(installed.json.data.launcher.file, file);
  assert.equal(installed.json.data.launcher.ok, true);
  assert.equal(statSync(file).mode & 0o111, 0o111);

  const installedLth = (...args: string[]) => {
    const r = spawnSync("sh", ["-c", 'lth "$@"', "sh", ...args], { cwd: repo, env, encoding: "utf8" });

    return { code: r.status, json: JSON.parse(r.stdout) };
  };

  const note = installedLth("doctor").json.data.notes.find((c: { name: string }) => c.name === "lth on PATH");

  assert.equal(note.ok, true);
  assert.ok(note.detail.includes(installed.json.data.hook.commit.slice(0, 7)), note.detail);

  // An argument with a space and a quote reaches lathe whole.
  assert.equal(installedLth("config", "set", "a", "it's one").code, 0);
  assert.equal(installedLth("config", "get", "a").json.data.value, "it's one");

  // The copy is no checkout: it names the one to install from, and touches nothing.
  const again = installedLth("install");

  assert.equal(again.code, 1);
  assert.ok(again.json.hint.includes(join(latheRoot, "bin", "lth.js")), again.json.hint);

  assert.equal(installedLth("uninstall").code, 0);
  assert.ok(!existsSync(file));
  assert.ok(!existsSync(join(home, ".claude", "skills", "lth-build")));
});

test("install says what to add when the launcher's folder is not on PATH, and so does doctor", (t) => {
  const { bin, file, run } = setup(t, false);
  const { launcher } = run(() => install(claude));

  assert.ok(existsSync(file));
  assert.equal(launcher.ok, false);
  assert.ok(launcher.detail.includes(`export PATH='${bin}':"$PATH"`), launcher.detail);
  assert.equal(run(() => launcherNote()).detail, launcher.detail);
});

test("an lth that is not lathe's is never overwritten nor removed, and is reported", (t) => {
  const { file, foreign, run } = setup(t);

  foreign();

  const before = readFileSync(file, "utf8");
  const { launcher } = run(() => install(claude));

  assert.equal(launcher.ok, false);
  assert.ok(launcher.detail.includes(file));
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(run(() => launcherNote()).ok, false);

  const removed = run(() => uninstall(claude));

  assert.equal(removed.launcher.ok, false);
  assert.ok(removed.launcher.detail.includes(file));
  assert.equal(readFileSync(file, "utf8"), before);
});

test("a launcher the user edited or replaced with a link is theirs: kept by install and uninstall", (t) => {
  const { home, file, run } = setup(t);

  run(() => install(claude));

  const ours = readFileSync(file, "utf8");
  const edited = `${ours}echo mine\n`;

  writeFileSync(file, edited);
  run(() => install(claude));
  run(() => uninstall(claude));
  assert.equal(readFileSync(file, "utf8"), edited);

  // Even a link to a launcher's exact text, or to nothing.
  const target = join(home, "target");

  rmSync(file);
  symlinkSync(target, file);
  run(() => install(claude));
  assert.ok(!existsSync(target), "nothing written through a dangling link");

  writeFileSync(target, ours);
  run(() => install(claude));
  run(() => uninstall(claude));
  assert.ok(lstatSync(file).isSymbolicLink());
  assert.equal(readFileSync(target, "utf8"), ours);
});

test("a launcher edited to run another lathe is the user's: kept and reported by install, uninstall and doctor", (t) => {
  const { file, run } = setup(t);
  const { hook } = run(() => install(claude));
  const ours = readFileSync(file, "utf8");
  const runtimes = join(hook.runs, "..", "..", "..");

  // A checkout, and paths that only look like a copy in lathe's runtime folder.
  for (const bin of [
    "/home/me/lathe/bin/lth.js",
    join(runtimes, "mine", "bin", "lth.js"),
    `${runtimes}/${hook.commit}/../mine/bin/lth.js`,
    join(runtimes, hook.commit, "bin", "other.js"),
  ]) {
    const edited = ours.replace(hook.runs, bin);

    assert.notEqual(edited, ours);
    writeFileSync(file, edited);

    assert.equal(run(() => install(claude)).launcher.ok, false, bin);
    assert.equal(run(() => launcherNote()).ok, false, bin);
    assert.equal(run(() => uninstall(claude)).launcher.ok, false, bin);
    assert.equal(readFileSync(file, "utf8"), edited);
  }
});

test("a launcher that lost its execute bit is reported as such, and install repairs it", (t) => {
  const { file, run } = setup(t);

  run(() => install(claude));
  chmodSync(file, 0o644);

  const note = run(() => launcherNote());

  assert.equal(note.ok, false);
  assert.match(note.detail, /not executable.*lth install/);

  const { launcher } = run(() => install(claude));

  assert.equal(launcher.changed, true);
  assert.equal(launcher.ok, true, launcher.detail);
  assert.equal(statSync(file).mode & 0o111, 0o111);
});

test("a launcher of an earlier install is updated to the new copy", (t) => {
  const { file, run } = setup(t);
  const { hook } = run(() => install(claude));
  const current = readFileSync(file, "utf8");

  writeFileSync(file, current.replaceAll(hook.commit, "0".repeat(40)));
  assert.equal(run(() => launcherNote()).ok, false, "its copy is gone");

  assert.equal(run(() => install(claude)).changed, true);
  assert.equal(readFileSync(file, "utf8"), current);
  assert.equal(run(() => install(claude)).changed, false);
});

test("a launcher that cannot be written is reported, and the hook is still installed", (t) => {
  const { home, bin, run } = setup(t);

  mkdirSync(join(home, ".local"), { recursive: true });
  writeFileSync(bin, "a file where the folder goes");

  const report = run(() => install(claude));

  assert.equal(report.launcher.ok, false);
  assert.equal(run(() => runtimeNote()).ok, true);
});

test("doctor: no lth on PATH, and another one found before lathe's", (t) => {
  const { home, env, file, foreign, run } = setup(t);
  const none = run(() => launcherNote());

  assert.equal(none.ok, false);
  assert.match(none.detail, /lth install/);

  run(() => install(claude));

  const other = join(home, "other", "lth");

  foreign(other);

  const shadowed = withEnv({ ...env, PATH: `${join(other, "..")}${delimiter}${env.PATH}` }, () => launcherNote());

  assert.equal(shadowed.ok, false);
  assert.ok(shadowed.detail.includes(other));

  // A file the shell would not run is passed over.
  chmodSync(other, 0o644);
  assert.equal(withEnv({ ...env, PATH: `${join(other, "..")}${delimiter}${env.PATH}` }, () => launcherNote()).ok, true);
  assert.ok(existsSync(file));
});

test("a copy inside a home that is a git repo is not taken for a checkout", (t) => {
  const { home, env, run } = setup(t);

  makeRepo(home, env);

  const { hook } = run(() => install(claude));
  const copy = join(hook.runs, "..", "..");
  const r = run(() => runtimeNote(copy));

  assert.ok(!r.detail.includes(git(home, env, "rev-parse", "HEAD").slice(0, 7)), r.detail);
});
