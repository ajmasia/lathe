import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { latheRoot } from "../src/runtime.ts";
import { git, isolatedEnv, tempDir } from "./helpers.ts";

const SCRIPT = readFileSync(join(latheRoot, "scripts", "install.sh"), "utf8");

/**
 * A lathe origin with a release per tag, each a stand-in: the real installer, a `bin/lth.js` that logs its call and
 * the release it belongs to, and an npm that logs where it ran. The script is piped to `sh` from another folder, as
 * `curl … | sh` does, with `LTH_REPO` naming the origin: no network.
 */
function origin(t: TestContext, tags: string[], { npmFails = false, npm = "" } = {}) {
  const home = tempDir(t);
  const tools = tempDir(t);
  const log = join(tools, "log");
  const env: NodeJS.ProcessEnv = {
    ...isolatedEnv(home),
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const bare = join(tempDir(t), "lathe.git");
  const work = tempDir(t);

  git(work, env, "init", "-q", "-b", "main");
  mkdirSync(join(work, "bin"));
  mkdirSync(join(work, "scripts"));
  writeFileSync(join(work, "scripts", "install.sh"), SCRIPT);
  writeFileSync(join(work, "package.json"), "{}");

  const release = (name: string) => {
    writeFileSync(
      join(work, "bin", "lth.js"),
      `require("node:fs").appendFileSync(${JSON.stringify(log)}, "lth ${name} " + process.argv.slice(2).join(" ") + " " + process.env.LTH_INSTALLER + "\\n"); console.log("{}");`,
    );
    git(work, env, "add", "-A");
    git(work, env, "commit", "-q", "-m", name);
  };

  for (const tag of tags) {
    release(tag);
    git(work, env, "tag", tag);
  }

  release("main");
  git(tempDir(t), env, "clone", "-q", "--bare", work, bare);

  writeFileSync(join(tools, "npm"), `#!/bin/sh\n${npm}echo "npm $1 $(pwd)" >> ${JSON.stringify(log)}\n${npmFails ? "exit 1\n" : ""}`);
  chmodSync(join(tools, "npm"), 0o755);

  const place = join(home, ".local", "share", "lth", "source");
  const pipe = (extra: NodeJS.ProcessEnv = {}) =>
    spawnSync("sh", [], {
      cwd: tempDir(t),
      input: SCRIPT,
      env: { ...env, PATH: [tools, env.PATH].join(delimiter), LTH_REPO: `file://${bare}`, ...extra },
      encoding: "utf8",
    });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const at = () => git(place, env, "describe", "--tags", "--exact-match");

  return { home, env, place, pipe, calls, at };
}

test("piped with no clone, the installer clones the latest release into lathe's place and installs it", (t) => {
  const { place, pipe, calls, at } = origin(t, ["v0.1.0", "v0.10.0", "v0.9.0"]);
  const r = pipe();

  assert.equal(r.status, 0, r.stderr);
  assert.equal(at(), "v0.10.0", "the highest release, by number, not by text");
  assert.deepEqual(calls(), [`npm ci ${place}`, "lth v0.10.0 install 1"]);
  assert.doesNotMatch(r.stdout, /will not move it/, "the clone is in its own place");
});

test("piped with no release yet, the installer installs main", (t) => {
  const { pipe, calls } = origin(t, []);
  const r = pipe();

  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls().at(-1), "lth main install 1");
});

test("LTH_VERSION installs that release; an unknown one stops and leaves nothing behind", (t) => {
  const { home, place, pipe, calls, at } = origin(t, ["v0.1.0", "v0.2.0"]);

  const unknown = pipe({ LTH_VERSION: "v9.9.9" });

  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /no release v9\.9\.9/);
  assert.ok(!existsSync(place));
  assert.deepEqual(
    readdirSync(home).filter((f) => f !== ".config" && f !== ".local"),
    [],
  );
  assert.deepEqual(calls(), []);

  const malformed = pipe({ LTH_VERSION: "main; rm -rf ~" });

  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /vX\.Y\.Z/);
  assert.ok(!existsSync(place));

  const r = pipe({ LTH_VERSION: "v0.1.0" });

  assert.equal(r.status, 0, r.stderr);
  assert.equal(at(), "v0.1.0");
});

test("a failed npm ci removes the clone the installer made, and only that", (t) => {
  const { place, pipe } = origin(t, ["v0.1.0"], { npmFails: true });

  mkdirSync(place, { recursive: true });

  const r = pipe();

  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /npm ci failed/);
  assert.ok(existsSync(place), "the empty folder that was there stays");
  assert.deepEqual(readdirSync(place), []);
});

test("a place already holding a clone points to lth update; anything else there stops it too, changing nothing", (t) => {
  const { pipe, calls } = origin(t, ["v0.1.0"]);

  pipe();

  const before = calls().length;
  const again = pipe();

  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /already in .*: run lth update/);
  assert.equal(calls().length, before);

  const other = origin(t, ["v0.1.0"]);

  mkdirSync(other.place, { recursive: true });
  writeFileSync(join(other.place, "notes.txt"), "mine");

  const busy = other.pipe();

  assert.notEqual(busy.status, 0);
  assert.match(busy.stderr, /is not empty/);
  assert.deepEqual(readdirSync(other.place), ["notes.txt"]);
  assert.deepEqual(other.calls(), []);
});

test("XDG_DATA_HOME moves lathe's place", (t) => {
  const { home, place, pipe } = origin(t, ["v0.1.0"]);
  const data = join(home, "data");
  const r = pipe({ XDG_DATA_HOME: data });

  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(data, "lth", "source", "bin", "lth.js")));
  assert.ok(!existsSync(place));
});

test("an install killed while it runs takes its clone back, so the line can run again", (t) => {
  const killer = `kill -TERM $PPID $(ps -o ppid= -p $PPID)\nexit 1\n`;
  const { place, pipe, calls } = origin(t, ["v0.1.0"], { npm: killer });
  const r = pipe();

  assert.notEqual(r.status, 0);
  assert.ok(!existsSync(place), "the clone was taken back");
  assert.deepEqual(calls(), []);
});

test("a place holding a clone lth was never installed from says how to finish it", (t) => {
  const { place, pipe } = origin(t, ["v0.1.0"]);

  mkdirSync(join(place, "bin"), { recursive: true });
  writeFileSync(join(place, "bin", "lth.js"), "");

  const r = pipe();

  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes(join(place, "scripts", "install.sh")), r.stderr);
});

test("a relative XDG_DATA_HOME is ignored, as lathe ignores it", (t) => {
  const { place, pipe } = origin(t, ["v0.1.0"]);
  const r = pipe({ XDG_DATA_HOME: "data" });

  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(place, "bin", "lth.js")));
});
