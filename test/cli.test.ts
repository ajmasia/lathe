import { spawn } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getValue, readRepoConfig, setValue, updateRepoConfig } from "../src/config.ts";
import { repoIdentity } from "../src/identity.ts";
import { done } from "../src/output.ts";
import { call, useHome } from "./harness.ts";
import { git, isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

/** Through lth: a home of its own and a repo. */
function setup(t: T, origin?: string) {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const repo = makeRepo(tempDir(t), env, origin);

  return { home, env, repo };
}

/** In-process: the same, with the home set on process.env for the test; the repo's id and config read as lth does. */
function inProcess(t: T, origin?: string) {
  const { home, env } = useHome(t);
  const repo = makeRepo(tempDir(t), env, origin);
  const id = (cwd = repo) => call(() => done(repoIdentity(cwd)));
  const get = (key: string, cwd = repo) => getValue(readRepoConfig(repoIdentity(cwd).id), key);
  const set = (key: string, value: string, cwd = repo) =>
    call(() => done(updateRepoConfig(repoIdentity(cwd).id, (doc) => setValue(doc, key, value))));

  return { home, env, repo, id, get, set };
}

test("every answer is JSON with a typed exit code; lth repo gives the id from the normalised origin, never its token", (t) => {
  const { home, env, repo } = setup(t, "https://user:token@github.com/owner/repo.git");
  const ok = lth(repo, env, "repo");

  assert.equal(ok.code, 0);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.code, 0);
  assert.deepEqual(
    { id: ok.json.data.id, source: ok.json.data.source, root: ok.json.data.root },
    { id: "github.com/owner/repo", source: "remote", root: repo },
  );
  assert.equal(ok.json.data.config, join(home, ".config", "lathe", "repos", "github.com", "owner", "repo.yaml"));
  assert.doesNotMatch(JSON.stringify(ok.json), /token/);

  const bad = lth(repo, env, "no-such-command");

  assert.equal(bad.code, 1);
  assert.equal(bad.json.ok, false);
  assert.equal(bad.json.code, 1);
  assert.match(bad.json.hint ?? "", /lth help/);
});

test("help lists the commands", (t) => {
  const { env, repo } = setup(t);
  const r = lth(repo, env, "help");

  assert.equal(r.code, 0);
  assert.ok(r.json.data.commands.some((c: { name: string }) => c.name === "doctor"));
});

test("help names the pull request shape as lathe's, not ai-rig's", (t) => {
  const { env, repo } = setup(t);
  const pr = lth(repo, env, "help").json.data.commands.find((c: { name: string }) => c.name === "pr");

  assert.match(pr.summary, /lathe's pull request shape/);
  assert.doesNotMatch(pr.summary, /ai-rig/);
});

test("without a remote the root commit is the id", (t) => {
  const { env, repo, id } = inProcess(t);
  const root = git(repo, env, "rev-list", "--max-parents=0", "HEAD");
  const r = id();

  assert.equal(r.data.id, `root/${root}`);
  assert.equal(r.data.source, "root-commit");
});

test("subdirectories, linked worktrees and clones share the id", (t) => {
  const { env, repo, id } = inProcess(t, "git@github.com:owner/repo.git");
  const sub = join(repo, "a", "b");

  mkdirSync(sub, { recursive: true });

  const wt = join(tempDir(t), "wt");

  git(repo, env, "worktree", "add", "-q", wt, "-b", "other");

  const clone = join(tempDir(t), "clone");

  git(repo, env, "clone", "-q", repo, clone);
  git(clone, env, "remote", "set-url", "origin", "https://github.com/owner/repo");

  const own = id().data.id;

  assert.equal(id(sub).data.id, own);
  assert.equal(id(wt).data.id, own);
  assert.equal(id(clone).data.id, own);
});

test("worktrees of a repo without a remote share the root-commit id", (t) => {
  const { env, repo, id } = inProcess(t);
  const wt = join(tempDir(t), "wt");

  git(repo, env, "worktree", "add", "-q", wt, "-b", "other");
  assert.equal(id(wt).data.id, id().data.id);
});

test("outside a repo, or in one with no commit and no remote, it fails with a hint", (t) => {
  const { env, id } = inProcess(t);
  const outside = id(tempDir(t));

  assert.equal(outside.code, 1);
  assert.ok(outside.hint);

  const empty = tempDir(t);

  git(empty, env, "init", "-q");

  const r = id(empty);

  assert.equal(r.code, 1);
  assert.match(r.hint ?? "", /commit|remote/);
});

test("config lives in the user's config directory and state in the state directory", (t) => {
  const { home, env, repo } = setup(t, "git@github.com:owner/repo.git");
  const set = lth(repo, env, "config", "set", "tracker.kind", "github");

  assert.equal(set.code, 0);

  const file = join(home, ".config", "lathe", "repos", "github.com", "owner", "repo.yaml");

  assert.match(readFileSync(file, "utf8"), /kind: github/);
  assert.ok(existsSync(join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "events.jsonl")));

  const get = lth(repo, env, "config", "get", "tracker.kind");

  assert.equal(get.json.data.value, "github");

  const missing = lth(repo, env, "config", "get", "tracker.nothing");

  assert.equal(missing.code, 3);
});

test("config refuses keys that would reach the prototype", (t) => {
  const { set } = inProcess(t);

  for (const key of ["__proto__.x", "a.constructor", "prototype", "a..b", ""]) {
    assert.equal(set(key, "v").code, 1, key);
  }

  assert.equal(({} as Record<string, unknown>).x, undefined);
});

test("doctor tells health from readiness", (t) => {
  const { env, repo } = setup(t, "git@github.com:owner/repo.git");
  const before = lth(repo, env, "doctor");

  assert.equal(before.code, 3);
  assert.ok(before.json.data.health.every((c: { ok: boolean }) => c.ok));
  assert.ok(before.json.data.readiness.some((c: { ok: boolean }) => !c.ok));
  assert.ok(before.json.hint);

  lth(repo, env, "config", "set", "tracker.kind", "github");
  lth(repo, env, "install");

  const after = lth(repo, env, "doctor");

  assert.equal(after.code, 0);
  assert.ok(after.json.data.readiness.every((c: { ok: boolean }) => c.ok));
});

test("using lathe leaves the repo unchanged, ignored files included", (t) => {
  const { env, repo } = setup(t, "git@github.com:owner/repo.git");
  const status = () => git(repo, env, "status", "--porcelain", "--ignored", "--untracked-files=all");
  const exclude = () => readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
  const before = { status: status(), exclude: exclude() };

  for (const args of [
    ["help"],
    ["repo"],
    ["doctor"],
    ["config", "set", "tracker.kind", "github"],
    ["config", "get", "tracker.kind"],
    ["doctor"],
  ]) {
    lth(repo, env, ...args);
  }

  assert.deepEqual({ status: status(), exclude: exclude() }, before);
});

test("review 1: a relative XDG directory is ignored, so nothing lands in the repo", (t) => {
  const { home, env, repo } = setup(t, "git@github.com:owner/repo.git");
  const relEnv = { ...env, XDG_CONFIG_HOME: "rel", XDG_STATE_HOME: "rels" };
  const before = git(repo, env, "status", "--porcelain", "--ignored", "--untracked-files=all");
  const r = lth(repo, relEnv, "config", "set", "a", "b");

  assert.equal(r.code, 0);
  assert.ok(r.json.data.file.startsWith(join(home, ".config")));
  lth(repo, relEnv, "doctor");
  assert.equal(git(repo, env, "status", "--porcelain", "--ignored", "--untracked-files=all"), before);
});

test("review 1: a clone of a local clone shares the id of the repo it came from", (t) => {
  const { env, repo, id } = inProcess(t, "git@github.com:owner/repo.git");
  const b = join(tempDir(t), "b");

  git(repo, env, "clone", "-q", repo, b);

  const c = join(tempDir(t), "c");

  git(b, env, "clone", "-q", b, c);
  assert.equal(id(b).data.id, "github.com/owner/repo");
  assert.equal(id(c).data.id, "github.com/owner/repo");
});

test("review 1: a local remote loop does not hang and falls back to the root commit", (t) => {
  const { env, repo, id } = inProcess(t);

  git(repo, env, "remote", "add", "origin", repo);
  assert.match(id().data.id, /^root\//);
});

test("review 1: a worktree on an orphan branch shares the root-commit id of the repo", (t) => {
  const { env, repo, id } = inProcess(t);
  const wt = join(tempDir(t), "wt");

  git(repo, env, "worktree", "add", "-q", "--orphan", "-b", "pages", wt);
  git(wt, env, "commit", "-q", "--allow-empty", "-m", "orphan");
  assert.equal(id(wt).data.id, id().data.id);
});

test("review 1: config set keeps comments and leaves other values as written", (t) => {
  const { home, get, set } = inProcess(t, "git@github.com:owner/repo.git");

  set("tracker.kind", "github");

  const file = join(home, ".config", "lathe", "repos", "github.com", "owner", "repo.yaml");

  writeFileSync(file, "# my notes\ntracker:\n  kind: github # inline\nnode: 1.10\nzip: 0123\nflag: false\n");
  assert.equal(set("other", "x").code, 0);

  const text = readFileSync(file, "utf8");

  for (const kept of ["# my notes", "kind: github # inline", "node: 1.10", "zip: 0123", "flag: false", "other: x"]) {
    assert.ok(text.includes(kept), `${kept} in:\n${text}`);
  }

  assert.equal(get("zip"), "0123");
  assert.equal(get("flag"), "false");
});

test("review 1: a broken config file gets a fix-the-file hint, and doctor is not ready", (t) => {
  const { home, env, repo } = setup(t, "git@github.com:owner/repo.git");

  lth(repo, env, "config", "set", "a", "b");

  const file = join(home, ".config", "lathe", "repos", "github.com", "owner", "repo.yaml");

  writeFileSync(file, "a: [\n");

  const r = lth(repo, env, "config", "get", "a");

  assert.equal(r.code, 1);
  assert.match(r.json.hint ?? "", /fix or remove/);
  assert.doesNotMatch(r.json.hint ?? "", /bug in lth/);

  const d = lth(repo, env, "doctor");

  assert.equal(d.code, 3);
  assert.ok(d.json.data.readiness.some((c: { name: string; ok: boolean }) => c.name === "repo config" && !c.ok));
});

test("review 2: a relative local remote resolves from the repo's top, also from a subdirectory", (t) => {
  const { env, repo, id } = inProcess(t, "git@github.com:owner/repo.git");
  const parent = tempDir(t);
  const a = join(parent, "A");

  git(repo, env, "clone", "-q", repo, a);
  git(a, env, "remote", "set-url", "origin", "git@github.com:owner/repo.git");

  const b = join(parent, "B");

  git(a, env, "clone", "-q", a, b);
  git(b, env, "remote", "set-url", "origin", "../A");

  const sub = join(b, "x", "y");

  mkdirSync(sub, { recursive: true });
  assert.equal(id(sub).data.id, "github.com/owner/repo");
});

test("review 2: merging unrelated histories keeps the root-commit id", (t) => {
  const { env, repo, id } = inProcess(t);
  const before = id().data.id;

  for (let i = 0; i < 6; i++) {
    git(repo, env, "checkout", "-q", "--orphan", `imp${i}`);
    git(repo, env, "commit", "-q", "--allow-empty", "-m", `import ${i}`);
    git(repo, env, "checkout", "-q", "main");
    git(repo, env, "merge", "-q", "--allow-unrelated-histories", "--no-edit", `imp${i}`);
  }

  assert.equal(id().data.id, before);
});

test("review 2: an empty or relative HOME is refused, so nothing lands in the repo", (t) => {
  const { env, repo } = setup(t, "git@github.com:owner/repo.git");
  const before = git(repo, env, "status", "--porcelain", "--ignored", "--untracked-files=all");

  for (const HOME of ["", "rel"]) {
    const bad = { ...env, HOME, XDG_CONFIG_HOME: "", XDG_STATE_HOME: "" };
    const r = lth(repo, bad, "config", "set", "a", "b");

    assert.equal(r.code, 1, `HOME=${JSON.stringify(HOME)}`);
    assert.match(r.json.hint ?? "", /HOME/);
    lth(repo, bad, "doctor");
  }

  assert.equal(git(repo, env, "status", "--porcelain", "--ignored", "--untracked-files=all"), before);
});

test("review 2: an unreadable config file keeps doctor's report and gets a fix hint", (t) => {
  const { home, env, repo } = setup(t, "git@github.com:owner/repo.git");
  const file = join(home, ".config", "lathe", "repos", "github.com", "owner", "repo.yaml");

  mkdirSync(file, { recursive: true });

  const d = lth(repo, env, "doctor");

  assert.equal(d.code, 3);
  assert.ok(d.json.data.health.length > 0);
  assert.ok(d.json.data.readiness.some((c: { name: string; ok: boolean }) => c.name === "repo config" && !c.ok));

  const r = lth(repo, env, "config", "get", "a");

  assert.equal(r.code, 1);
  assert.doesNotMatch(r.json.hint ?? "", /bug in lth/);
});

test("review 2: a file of comments only keeps them, a list on the way is refused, a symlink is written through", (t) => {
  const { home, set } = inProcess(t, "git@github.com:owner/repo.git");
  const dir = join(home, ".config", "lathe", "repos", "github.com", "owner");

  mkdirSync(dir, { recursive: true });

  const target = join(tempDir(t), "dotfiles.yaml");

  writeFileSync(target, "# notes for this repo\n# tracker: github\n");
  symlinkSync(target, join(dir, "repo.yaml"));

  assert.equal(set("k", "v").code, 0);
  assert.ok(lstatSync(join(dir, "repo.yaml")).isSymbolicLink());

  const text = readFileSync(target, "utf8");

  assert.ok(text.includes("# notes for this repo") && text.includes("k: v"), text);

  writeFileSync(target, "labels:\n  - x\n  - y\n");

  assert.equal(set("labels.extra", "z").code, 1);
  assert.match(readFileSync(target, "utf8"), /- x/);
});

test("review 3: a relative local remote resolves from the main worktree, also in a linked worktree", (t) => {
  const { env, repo, id } = inProcess(t, "git@github.com:owner/repo.git");
  const parent = tempDir(t);
  const a = join(parent, "A");

  git(repo, env, "clone", "-q", repo, a);
  git(a, env, "remote", "set-url", "origin", "git@github.com:owner/repo.git");

  const b = join(parent, "B");

  git(a, env, "clone", "-q", a, b);
  git(b, env, "remote", "set-url", "origin", "../A");

  const wt = join(parent, "far", "deeper", "wt");

  git(b, env, "worktree", "add", "-q", wt, "-b", "w");
  assert.equal(id(wt).data.id, "github.com/owner/repo");
});

test("review 3: a shallow clone without a remote id is refused with a hint", (t) => {
  const { env, repo, id } = inProcess(t);

  git(repo, env, "commit", "-q", "--allow-empty", "-m", "second");
  git(repo, env, "commit", "-q", "--allow-empty", "-m", "third");

  const e = join(tempDir(t), "e");

  git(repo, env, "clone", "-q", "--depth", "1", `file://${repo}`, e);

  const r = id(e);

  assert.equal(r.code, 1);
  assert.match(r.hint ?? "", /unshallow/);
});

test("review 3: parallel config set calls keep every key", async (t) => {
  const { home, env, repo } = setup(t, "git@github.com:owner/repo.git");
  const cli = join(import.meta.dirname, "..", "src", "cli.ts");
  const runs = Array.from(
    { length: 10 },
    (_, i) =>
      new Promise<number | null>((done) => {
        const p = spawn(process.execPath, [cli, "config", "set", `k${i}`, "v"], { cwd: repo, env, stdio: "ignore" });

        p.on("close", done);
      }),
  );

  assert.deepEqual(await Promise.all(runs), Array(10).fill(0));

  const text = readFileSync(join(home, ".config", "lathe", "repos", "github.com", "owner", "repo.yaml"), "utf8");

  for (let i = 0; i < 10; i++) assert.match(text, new RegExp(`^k${i}: v$`, "m"));
});

test("review 3: YAML aliases resolve on get and are refused on the way of a set", (t) => {
  const { home, get, set } = inProcess(t, "git@github.com:owner/repo.git");

  set("a", "b");

  const file = join(home, ".config", "lathe", "repos", "github.com", "owner", "repo.yaml");

  writeFileSync(file, "base: &b\n  kind: github\nother: *b\nscalar: &s hello\nref: *s\n");
  assert.deepEqual(get("other"), { kind: "github" });
  assert.equal(get("ref"), "hello");
  assert.equal(get("other.kind"), "github");
  assert.equal(set("other.y", "z").code, 1);
  assert.match(readFileSync(file, "utf8"), /^other: \*b$/m, "the alias is left as it was");
});

test("issue 3 review 1: config set takes values that start with a dash", (t) => {
  const { env, repo } = setup(t, "git@github.com:owner/repo.git");

  assert.equal(lth(repo, env, "config", "set", "some.key", "-1").code, 0);
  assert.equal(lth(repo, env, "config", "get", "some.key").json.data.value, "-1");
});

test("config set refuses an approvals value lathe cannot use, and writes nothing", (t) => {
  const { env, repo } = setup(t, "git@github.com:owner/repo.git");

  assert.notEqual(lth(repo, env, "config", "set", "approvals", "sometimes").code, 0);
  assert.equal(lth(repo, env, "config", "get", "approvals").code, 3);
  assert.equal(lth(repo, env, "config", "set", "approvals", "policy").code, 0);
});

test("lth decisions --accept takes the task and the ids the user accepts; without --accept, no argument", (t) => {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const accept = lth(repo, env, "decisions", "--accept", "6", "abc", "def");

  assert.equal(accept.code, 3, JSON.stringify(accept.json));
  assert.match(accept.json.error!, /no task for 6/, "the ids reach the command");
  assert.equal(lth(repo, env, "decisions", "abc").code, 1);
  assert.deepEqual(lth(repo, env, "decisions").json.data, { decisions: [] });
});
