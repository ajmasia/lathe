import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { LthError } from "../src/output.ts";
import { runtimesDir, sourceDir } from "../src/paths.ts";
import { installedRecord, latheRoot, recordRuntime, uninstall } from "../src/runtime.ts";
import { changesBetween, installClone, releases, update, version } from "../src/update.ts";
import { useHome } from "./harness.ts";
import { git, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

const CHANGELOG = (versions: string[]) =>
  [
    "# Changelog",
    "",
    "## [Unreleased]",
    "",
    "### Added",
    "",
    "- next thing",
    "",
    ...versions.flatMap((v) => [`## [${v}] - 2026-12-01`, "", "### Added", "", `- in ${v}`, ""]),
  ].join("\n");

/**
 * A throwaway home with lathe "installed" from the installer's clone: an origin with releases `tags` (each a commit
 * with its own changelog) and main one commit past the last, cloned into the clone's place at `at`.
 */
function installed(t: T, tags: string[], at?: string) {
  const { home, env } = useHome(t);
  const origin = tempDir(t);
  const work = tempDir(t);

  git(origin, env, "init", "-q", "--bare", "-b", "main");
  git(work, env, "init", "-q", "-b", "main");
  git(work, env, "remote", "add", "origin", origin);
  writeFileSync(join(work, "package.json"), JSON.stringify({ version: "0.0.0" }));

  const released: string[] = [];

  for (const tag of tags) {
    released.unshift(tag.slice(1));
    writeFileSync(join(work, "CHANGELOG.md"), CHANGELOG(released));
    git(work, env, "add", "-A");
    git(work, env, "commit", "-q", "-m", tag);
    git(work, env, "tag", tag);
  }

  writeFileSync(join(work, "CHANGELOG.md"), CHANGELOG(released));
  writeFileSync(join(work, "next"), "x");
  git(work, env, "add", "-A");
  git(work, env, "commit", "-q", "-m", "next");
  git(work, env, "push", "-q", "origin", "main", "--tags");

  const clone = sourceDir();

  mkdirSync(join(clone, ".."), { recursive: true });
  git(home, env, "clone", "-q", origin, clone);

  if (at) git(clone, env, "checkout", "-q", "--detach", at);

  mkdirSync(runtimesDir(), { recursive: true });
  writeFileSync(
    join(runtimesDir(), "installed.json"),
    JSON.stringify({ current: git(clone, env, "rev-parse", "HEAD"), from: clone, installer: true }),
  );

  const calls: string[] = [];

  const installs = (dir: string) => {
    const now = git(dir, env, "rev-parse", "HEAD");

    calls.push(now);
    writeFileSync(join(runtimesDir(), "installed.json"), JSON.stringify({ current: now, from: dir, installer: true }));

    return { ok: true, detail: "installed" };
  };

  return { home, env, origin, work, clone, calls, installs, head: () => git(clone, env, "rev-parse", "HEAD") };
}

/** The refusal `fn` throws. */
function refusal(fn: () => unknown): LthError {
  try {
    fn();
  } catch (e) {
    if (e instanceof LthError) return e;

    throw e;
  }

  throw new Error("it did not refuse");
}

test("releases sorts release tags by number, highest first, and leaves the rest out", () => {
  assert.deepEqual(releases(["v0.9.0", "v0.10.0", "v0.2.1", "nightly", "v1.0.0-rc.1", "v0.10.1"]), [
    "v0.10.1",
    "v0.10.0",
    "v0.9.0",
    "v0.2.1",
  ]);
});

test("changesBetween gives the releases between a lower bound, left out, and a higher one, never Unreleased", () => {
  const log = CHANGELOG(["0.3.0", "0.2.0", "0.1.0"]);

  assert.deepEqual(changesBetween(log, "v0.1.0", "v0.3.0").match(/in [\d.]+/g), ["in 0.3.0", "in 0.2.0"]);
  assert.deepEqual(changesBetween(log, undefined, "v0.1.0").match(/in [\d.]+/g), ["in 0.1.0"]);
  assert.deepEqual(changesBetween(log, "v0.2.0", undefined).match(/in [\d.]+/g), ["in 0.3.0"]);
  assert.equal(changesBetween(log, undefined, undefined).includes("next thing"), false);
});

test("update previews the move to the latest release with the changelog in between, and applies only the approved hash", (t) => {
  const { clone, calls, installs, head, env } = installed(t, ["v0.1.0", "v0.2.0", "v0.3.0"], "v0.1.0");
  const before = head();
  const preview = refusal(() => update({ installs }));

  assert.equal(preview.code, 3);

  const data = preview.data as { from: string; to: string; direction: string; changes: string; hash: string };

  assert.equal(data.from, "v0.1.0");
  assert.equal(data.to, "v0.3.0");
  assert.equal(data.direction, "up");
  assert.deepEqual(data.changes.match(/in [\d.]+/g), ["in 0.3.0", "in 0.2.0"]);
  assert.equal(head(), before, "a preview moves nothing");
  assert.equal(calls.length, 0);

  assert.equal(refusal(() => update({ installs, approve: "0".repeat(64) })).code, 3);
  assert.equal(head(), before);

  const done = update({ installs, approve: data.hash });

  assert.equal(done.updated, true);
  assert.equal(head(), git(clone, env, "rev-parse", "v0.3.0^{commit}"));
  assert.deepEqual(calls, [head()]);
  assert.equal(update({ installs }).updated, false, "already at the latest");
});

test("update --to goes to a given release, down included, and refuses one that is not a release", (t) => {
  const { clone, installs, head, env } = installed(t, ["v0.1.0", "v0.2.0", "v0.3.0"], "v0.3.0");
  const data = refusal(() => update({ installs, to: "v0.1.0" })).data as { direction: string; changes: string; hash: string };

  assert.equal(data.direction, "down");
  assert.deepEqual(data.changes.match(/in [\d.]+/g), ["in 0.3.0", "in 0.2.0"]);

  update({ installs, to: "v0.1.0", approve: data.hash });
  assert.equal(head(), git(clone, env, "rev-parse", "v0.1.0^{commit}"));

  const unknown = refusal(() => update({ installs, to: "v9.9.9" }));

  assert.equal(unknown.code, 1);
  assert.match(unknown.hint, /v0\.3\.0, v0\.2\.0, v0\.1\.0/);
});

test("with no release yet, update moves main to origin's and says so", (t) => {
  const { clone, installs, head, env, work } = installed(t, []);

  mkdirSync(join(work, "changes"), { recursive: true });
  writeFileSync(join(work, "changes", "7.md"), "Added\n\n- a later thing (#7)\n");
  git(work, env, "add", "-A");
  git(work, env, "commit", "-q", "-m", "later");
  git(work, env, "push", "-q", "origin", "main");

  const data = refusal(() => update({ installs })).data as { noRelease: string; hash: string; changes: string };

  assert.match(data.noRelease, /no release yet/);
  assert.match(data.changes, /Not released yet:[\s\S]*a later thing \(#7\)/);
  assert.equal(data.changes.includes("next thing"), false, "never the old Unreleased entries");

  update({ installs, approve: data.hash });
  assert.equal(head(), git(work, env, "rev-parse", "HEAD"));
  assert.equal(git(clone, env, "symbolic-ref", "--short", "HEAD"), "main");

  // Commits of its own on main are never dropped.
  git(clone, env, "commit", "-q", "--allow-empty", "-m", "ahead");
  writeFileSync(join(runtimesDir(), "installed.json"), JSON.stringify({ current: head(), from: clone, installer: true }));
  assert.match(refusal(() => update({ installs })).message, /origin does not have/);
});

test("update refuses a clone with local changes, one on neither a release nor main, and a development checkout", (t) => {
  const { clone, installs, env } = installed(t, ["v0.1.0", "v0.2.0"], "v0.1.0");

  writeFileSync(join(clone, "CHANGELOG.md"), "changed");
  assert.match(refusal(() => update({ installs })).message, /local changes/);
  git(clone, env, "checkout", "-q", "--", "CHANGELOG.md");

  git(clone, env, "checkout", "-q", "-b", "mine");
  git(clone, env, "commit", "-q", "--allow-empty", "-m", "mine");
  assert.match(refusal(() => update({ installs })).message, /neither a release tag nor main/);
  git(clone, env, "checkout", "-q", "--detach", "v0.1.0");

  writeFileSync(join(runtimesDir(), "installed.json"), JSON.stringify({ current: "a".repeat(40), from: latheRoot }));

  const dev = refusal(() => update({ installs }));

  assert.match(dev.message, /development checkout/);
  assert.ok(dev.hint.includes(join(latheRoot, "bin", "lth.js")), dev.hint);
});

test("install records the installer's clone only when the installer runs it, and keeps it on a plain install after", (t) => {
  const { env } = useHome(t);
  const runtime = (from: string) => ({ dir: "", bin: "", commit: "b".repeat(40), dirty: false, from });

  mkdirSync(runtimesDir(), { recursive: true });
  mkdirSync(sourceDir(), { recursive: true });

  recordRuntime(runtime(sourceDir()));
  assert.equal(installedRecord().installer, undefined, "a plain install from that folder is not the installer's");

  process.env.LTH_INSTALLER = "1";
  recordRuntime(runtime(latheRoot));
  assert.equal(installedRecord().installer, undefined, "never a development checkout");

  recordRuntime(runtime(sourceDir()));
  assert.equal(installedRecord().installer, true);

  process.env.LTH_INSTALLER = env.LTH_INSTALLER;
  delete process.env.LTH_INSTALLER;
  recordRuntime(runtime(sourceDir()));
  assert.equal(installedRecord().installer, true);
});

test("uninstall removes the installer's clone, and never a checkout of the user's", (t) => {
  const { clone } = installed(t, ["v0.1.0"], "v0.1.0");

  assert.equal(uninstall(claude).source, clone);
  assert.ok(!existsSync(clone));

  const mine = installed(t, ["v0.1.0"], "v0.1.0");

  writeFileSync(join(runtimesDir(), "installed.json"), JSON.stringify({ current: "a".repeat(40), from: mine.clone }));
  assert.equal(uninstall(claude).source, undefined);
  assert.ok(existsSync(mine.clone));
});

test("version names the version, the commit that runs, its folder and where it was installed from", (t) => {
  const { clone, head } = installed(t, ["v0.1.0", "v0.2.0"], "v0.2.0");
  const data = version(clone) as {
    version: string;
    release: string;
    commit: string;
    runs: string;
    installed: { from: string; by: string };
  };

  assert.equal(data.release, "v0.2.0");
  assert.equal(data.commit, head());
  assert.equal(data.runs, clone);
  assert.equal(data.installed.from, clone);
  assert.equal(data.installed.by, "installer");
  assert.equal(data.version, JSON.parse(readFileSync(join(clone, "package.json"), "utf8")).version);
});

test("the installer checks its tools, installs the dependencies, then runs the clone's lth install as the installer", (t) => {
  const { env } = useHome(t);
  const clone = tempDir(t);
  const tools = tempDir(t);
  const log = join(tools, "log");

  mkdirSync(join(clone, "bin"), { recursive: true });
  mkdirSync(join(clone, "scripts"), { recursive: true });
  writeFileSync(join(clone, "scripts", "install.sh"), readFileSync(join(latheRoot, "scripts", "install.sh")));
  writeFileSync(
    join(clone, "bin", "lth.js"),
    `require("node:fs").appendFileSync(${JSON.stringify(log)}, "lth " + process.argv.slice(2).join(" ") + " " + process.env.LTH_INSTALLER + "\\n"); console.log("{}");`,
  );
  writeFileSync(join(clone, "package.json"), "{}");
  writeFileSync(join(tools, "npm"), `#!/bin/sh\necho "npm $1 $(pwd)" >> ${JSON.stringify(log)}\n`);
  chmodSync(join(tools, "npm"), 0o755);

  const run = (extra: NodeJS.ProcessEnv = {}) =>
    spawnSync("sh", [join(clone, "scripts", "install.sh")], {
      env: { ...env, PATH: [tools, env.PATH].join(delimiter), ...extra },
      encoding: "utf8",
    });

  const r = run();

  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [`npm ci ${clone}`, "lth install 1"]);
  assert.match(r.stdout, /will not move it/, "a clone elsewhere is told update will not move it");

  const empty = tempDir(t);

  writeFileSync(join(empty, "node"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(empty, "node"), 0o755);

  const noGit = spawnSync("/bin/sh", [join(clone, "scripts", "install.sh")], { env: { ...env, PATH: empty }, encoding: "utf8" });

  assert.notEqual(noGit.status, 0);
  assert.match(noGit.stderr, /git is required/);
});

test("a clone on main past the last release goes down to it, with what it takes away from main", (t) => {
  const { clone, installs, work, env, head } = installed(t, ["v0.1.0"]);

  mkdirSync(join(work, "changes"), { recursive: true });
  writeFileSync(join(work, "changes", "9.md"), "Added\n\n- on main only (#9)\n");
  git(work, env, "add", "-A");
  git(work, env, "commit", "-q", "-m", "fragment");
  git(work, env, "push", "-q", "origin", "main");
  git(clone, env, "pull", "-q", "--ff-only");
  writeFileSync(join(runtimesDir(), "installed.json"), JSON.stringify({ current: head(), from: clone, installer: true }));

  const data = refusal(() => update({ installs })).data as { to: string; direction: string; changes: string };

  assert.equal(data.to, "v0.1.0");
  assert.equal(data.direction, "down");
  assert.match(data.changes, /Not released yet:[\s\S]*on main only \(#9\)/);
  assert.equal(data.changes.includes("in 0.1.0"), false, "v0.1.0 itself stays");
});

test("update refuses to drop commits origin does not have, and an install that did not finish", (t) => {
  const { clone, installs, env, head } = installed(t, ["v0.1.0", "v0.2.0"]);
  const record = () =>
    writeFileSync(join(runtimesDir(), "installed.json"), JSON.stringify({ current: head(), from: clone, installer: true }));

  git(clone, env, "commit", "-q", "--allow-empty", "-m", "mine");
  record();
  assert.match(refusal(() => update({ installs })).message, /origin does not have/);
  git(clone, env, "reset", "-q", "--hard", "origin/main");
  record();

  const failed = (dir: string) => (void dir, { ok: false, detail: "npm ci failed" });
  const preview = refusal(() => update({ installs: failed })).data as { hash: string };

  assert.match(refusal(() => update({ installs: failed, approve: preview.hash })).message, /installing it failed/);

  const after = refusal(() => update({ installs }));

  assert.equal(after.code, 1);
  assert.match(after.message, /did not finish/);
  assert.ok(after.hint.includes(join(clone, "scripts", "install.sh")), after.hint);
});

test("the installer's place is a folder of its own: a link there is a checkout of the user's, never removed", (t) => {
  const { home } = useHome(t);
  const mine = join(home, "mine");

  mkdirSync(join(mine, ".git"), { recursive: true });
  mkdirSync(join(sourceDir(), ".."), { recursive: true });
  symlinkSync(mine, sourceDir());
  mkdirSync(runtimesDir(), { recursive: true });

  process.env.LTH_INSTALLER = "1";
  recordRuntime({ dir: "", bin: "", commit: "c".repeat(40), dirty: false, from: mine });
  delete process.env.LTH_INSTALLER;
  assert.equal(installedRecord().installer, undefined);

  writeFileSync(join(runtimesDir(), "installed.json"), JSON.stringify({ current: "c".repeat(40), from: mine, installer: true }));
  assert.equal(uninstall(claude).source, undefined);
  assert.ok(existsSync(join(mine, ".git")));
});

test("uninstall keeps the installer's clone when it holds changes or commits origin does not have", (t) => {
  const { clone, env } = installed(t, ["v0.1.0"], "v0.1.0");

  git(clone, env, "commit", "-q", "--allow-empty", "-m", "mine");

  const removed = uninstall(claude);

  assert.equal(removed.source, undefined);
  assert.match(removed.warning ?? "", /kept/);
  assert.ok(existsSync(clone));
});

test("version gives the release of the commit that runs, not of where the clone is now", (t) => {
  const { clone, env } = installed(t, ["v0.1.0", "v0.2.0"], "v0.2.0");
  const copy = tempDir(t);

  writeFileSync(join(copy, "package.json"), JSON.stringify({ version: "0.1.0" }));
  writeFileSync(
    join(runtimesDir(), "installed.json"),
    JSON.stringify({ current: git(clone, env, "rev-parse", "v0.1.0^{commit}"), from: clone, installer: true }),
  );

  assert.equal((version(copy) as { release: string }).release, "v0.1.0");
});

test("uninstall keeps the clone with work on another branch, in a stash, or when git cannot check it", (t) => {
  const { clone, env } = installed(t, ["v0.1.0"], "v0.1.0");

  git(clone, env, "checkout", "-q", "-b", "mine");
  git(clone, env, "commit", "-q", "--allow-empty", "-m", "mine");
  git(clone, env, "checkout", "-q", "--detach", "v0.1.0");
  assert.match(uninstall(claude).warning ?? "", /commits origin does not have/);
  assert.ok(existsSync(clone));

  const stashed = installed(t, ["v0.1.0"], "v0.1.0");

  writeFileSync(join(stashed.clone, "CHANGELOG.md"), "mine");
  git(stashed.clone, env, "stash", "-q");
  assert.match(uninstall(claude).warning ?? "", /stash/);

  const broken = installed(t, ["v0.1.0"], "v0.1.0");

  writeFileSync(join(broken.clone, ".git", "HEAD"), "garbage");
  assert.match(uninstall(claude).warning ?? "", /could not check/);
  assert.ok(existsSync(broken.clone));
});

test("between two releases the numbers say up or down, also off the main line", (t) => {
  const { clone, installs, work, env } = installed(t, ["v0.1.0", "v0.2.0"], "v0.2.0");

  git(work, env, "checkout", "-q", "-b", "fix", "v0.1.0");
  git(work, env, "commit", "-q", "--allow-empty", "-m", "fix");
  git(work, env, "tag", "v0.1.1");
  git(work, env, "push", "-q", "origin", "--tags");
  void clone;

  const data = refusal(() => update({ installs, to: "v0.1.1" })).data as { direction: string; changes: string };

  assert.equal(data.direction, "down");
  assert.deepEqual(data.changes.match(/in [\d.]+/g), ["in 0.2.0"]);
});

test("installClone runs npm ci, then the clone's own lth install as the installer, and says which failed", (t) => {
  const { env } = useHome(t);
  const clone = tempDir(t);
  const tools = tempDir(t);
  const log = join(tools, "log");

  mkdirSync(join(clone, "bin"), { recursive: true });
  writeFileSync(
    join(clone, "bin", "lth.js"),
    `require("node:fs").appendFileSync(${JSON.stringify(log)}, "lth " + process.argv[2] + " " + process.env.LTH_INSTALLER + "\\n"); console.log("{}");`,
  );
  writeFileSync(join(tools, "npm"), `#!/bin/sh\necho "npm $1" >> ${JSON.stringify(log)}\n[ -z "$FAIL_NPM" ]\n`);
  chmodSync(join(tools, "npm"), 0o755);
  process.env.PATH = [tools, env.PATH].join(delimiter);

  assert.equal(installClone(clone).ok, true);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["npm ci", "lth install 1"]);

  process.env.FAIL_NPM = "1";

  const failed = installClone(clone);

  assert.equal(failed.ok, false);
  assert.match(failed.detail, /npm ci failed/);
});

test("the installer refuses an old Node or no npm, and says when lth is not ready to run", (t) => {
  const { env } = useHome(t);
  const clone = tempDir(t);
  const tools = tempDir(t);

  mkdirSync(join(clone, "bin"), { recursive: true });
  mkdirSync(join(clone, "scripts"), { recursive: true });
  writeFileSync(join(clone, "scripts", "install.sh"), readFileSync(join(latheRoot, "scripts", "install.sh")));
  writeFileSync(
    join(clone, "bin", "lth.js"),
    `console.log(JSON.stringify({ ok: true, code: 0, data: { launcher: { ok: false, detail: "add ~/.local/bin to PATH" } } }));`,
  );

  const tool = (name: string, body: string) => {
    writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(tools, name), 0o755);
  };

  const run = () =>
    spawnSync("/bin/sh", [join(clone, "scripts", "install.sh")], {
      env: { ...env, PATH: [tools, "/usr/bin", "/bin"].join(delimiter) },
      encoding: "utf8",
    });

  tool("git", "exit 0");
  tool("node", 'case "$1" in -p) echo 22;; --version) echo v22.0.0;; esac');
  tool("npm", "exit 0");
  assert.match(run().stderr, /Node 24 or later is required \(found v22/);

  rmSync(join(tools, "npm"));
  tool("node", `case "$1" in -p) echo 24;; *) exec ${JSON.stringify(process.execPath)} "$@";; esac`);
  assert.match(run().stderr, /npm is required/);

  tool("npm", "exit 0");

  const r = run();

  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /installed, but lth is not ready to run: add ~\/\.local\/bin to PATH/);
});
