import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { nfc, sameName } from "../src/text.ts";
import { git, isolatedEnv, lth, lthAsync, makeRepo, tempDir } from "./helpers.ts";

function upstreamAndClone(t: Parameters<typeof tempDir>[0], base = "main") {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const upstream = tempDir(t);

  git(upstream, env, "init", "-q", "-b", base);
  git(upstream, env, "commit", "-q", "--allow-empty", "-m", "first");

  const clone = join(tempDir(t), "clone");

  git(upstream, env, "clone", "-q", upstream, clone);

  return { home, env, upstream, clone };
}

test("facts: root, main worktree, branch and base from a normal clone", (t) => {
  const { env, clone } = upstreamAndClone(t, "trunk");
  const r = lth(clone, env, "git");

  assert.equal(r.code, 0);
  assert.equal(r.json.data.root, clone);
  assert.equal(r.json.data.mainWorktree, clone);
  assert.equal(r.json.data.branch, "trunk");
  assert.equal(r.json.data.base, "trunk");
  assert.equal(r.json.data.baseSource, "origin/HEAD");
});

test("base: without origin/HEAD it comes from what the remote reports", (t) => {
  const { env, upstream } = upstreamAndClone(t, "trunk");
  const clone = tempDir(t);

  git(clone, env, "init", "-q", "-b", "work");
  git(clone, env, "remote", "add", "origin", upstream);
  git(clone, env, "fetch", "-q", "origin");
  git(clone, env, "checkout", "-q", "-b", "work", "origin/trunk");
  // git 2.48 and later create origin/HEAD on fetch: remove it to get the case being tested.
  git(clone, env, "remote", "set-head", "origin", "-d");
  assert.throws(() => git(clone, env, "symbolic-ref", "-q", "refs/remotes/origin/HEAD"), "no origin/HEAD");

  const r = lth(clone, env, "git");

  assert.equal(r.json.data.base, "trunk");
  assert.equal(r.json.data.baseSource, "remote");
});

test("base: an unreachable remote does not hang and falls back to main or master", (t) => {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const repo = makeRepo(tempDir(t), env, "ssh://git@unreachable.invalid/x/y.git");
  const start = Date.now();
  const r = lth(repo, env, "git");

  assert.ok(Date.now() - start < 15_000);
  assert.equal(r.json.data.base, "main");
  assert.equal(r.json.data.baseSource, "local");
});

test("base: the repo's config and --base win", (t) => {
  const { env, clone } = upstreamAndClone(t);

  git(clone, env, "branch", "develop");
  git(clone, env, "branch", "release");
  lth(clone, env, "config", "set", "git.base", "develop");
  assert.equal(lth(clone, env, "git").json.data.base, "develop");
  assert.equal(lth(clone, env, "git").json.data.baseSource, "config");
  assert.equal(lth(clone, env, "git", "--base", "release").json.data.base, "release");
});

test("review 1: a base with no branch to measure from asks to act, it is not an empty success", (t) => {
  const { env, clone } = upstreamAndClone(t);
  const r = lth(clone, env, "git", "--base", "mian");

  assert.equal(r.code, 3);
  assert.match(r.json.error ?? "", /mian/);
  assert.match(r.json.hint ?? "", /fetch|--base/);
});

test("review 1: an empty --base is refused", (t) => {
  const { env, clone } = upstreamAndClone(t);
  const r = lth(clone, env, "git", "--base", "");

  assert.equal(r.code, 1);
  assert.match(r.json.error ?? "", /--base needs a value/);
});

test("review 1: a base with unpushed commits does not count them as the branch's own", (t) => {
  const { env, clone } = upstreamAndClone(t);

  git(clone, env, "checkout", "-q", "-b", "base1");
  writeFileSync(join(clone, "a.txt"), "a\n");
  git(clone, env, "add", "a.txt");
  git(clone, env, "commit", "-q", "-m", "A");
  git(clone, env, "push", "-q", "origin", "base1");
  writeFileSync(join(clone, "b.txt"), "b\n");
  git(clone, env, "add", "b.txt");
  git(clone, env, "commit", "-q", "-m", "B, not pushed");
  git(clone, env, "checkout", "-q", "-b", "feat");
  writeFileSync(join(clone, "f.txt"), "f\n");
  git(clone, env, "add", "f.txt");
  git(clone, env, "commit", "-q", "-m", "F");

  const r = lth(clone, env, "git", "--base", "base1").json.data;

  assert.equal(r.mergeBase, git(clone, env, "rev-parse", "base1"));
  assert.deepEqual(r.changed, ["f.txt"]);
});

test("review 1: a remote that accepts the connection and then stalls does not hang", async (t) => {
  const server = createServer(() => {});

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());

  const port = (server.address() as AddressInfo).port;
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const repo = makeRepo(tempDir(t), env, `ssh://git@127.0.0.1:${port}/x/y.git`);
  const start = Date.now();
  const r = await lthAsync(repo, env, "git");

  assert.ok(Date.now() - start < 20_000, `took ${Date.now() - start} ms`);
  assert.equal(r.json.data.base, "main");
});

test("facts: the same from a subdirectory and a linked worktree, whose main worktree is the clone", (t) => {
  const { env, clone } = upstreamAndClone(t);
  const sub = join(clone, "a", "b");

  mkdirSync(sub, { recursive: true });

  const wt = join(tempDir(t), "wt");

  git(clone, env, "worktree", "add", "-q", wt, "-b", "feature");

  const fromSub = lth(sub, env, "git").json.data;

  assert.equal(fromSub.root, clone);
  assert.equal(fromSub.base, "main");

  const fromWt = lth(wt, env, "git").json.data;

  assert.equal(fromWt.root, wt);
  assert.equal(fromWt.mainWorktree, clone);
  assert.equal(fromWt.branch, "feature");
  assert.equal(fromWt.base, "main");
});

test("facts: a detached HEAD has no branch", (t) => {
  const { env, clone } = upstreamAndClone(t);

  git(clone, env, "checkout", "-q", "--detach");
  assert.equal(lth(clone, env, "git").json.data.branch, null);
});

test("merge base: measured from the moved remote base, not a stale local one", (t) => {
  const { env, upstream, clone } = upstreamAndClone(t);

  git(clone, env, "checkout", "-q", "-b", "feature");
  git(clone, env, "commit", "-q", "--allow-empty", "-m", "work");
  git(upstream, env, "commit", "-q", "--allow-empty", "-m", "base moved");
  git(clone, env, "fetch", "-q", "origin");
  git(clone, env, "rebase", "-q", "origin/main");

  const originMain = git(clone, env, "rev-parse", "origin/main");

  assert.notEqual(git(clone, env, "rev-parse", "main"), originMain, "local main is stale");

  const r = lth(clone, env, "git").json.data;

  assert.equal(r.mergeBase, originMain);
  assert.deepEqual(r.changed, []);
});

test("changed files: non-ASCII names come unquoted and in NFC, whatever form they were written in", (t) => {
  const { env, clone } = upstreamAndClone(t);

  git(clone, env, "checkout", "-q", "-b", "feature");
  writeFileSync(join(clone, "résumé.md"), "x\n");
  writeFileSync(join(clone, "plain.md"), "y\n");
  git(clone, env, "add", "-A");
  git(clone, env, "commit", "-q", "-m", "files");

  const r = lth(clone, env, "git").json.data;

  assert.ok(!r.changed.some((f: string) => f.includes("\\")), "unquoted");
  assert.deepEqual(r.changed.map(nfc).sort(), ["plain.md", "résumé.md"]);
  assert.ok(r.changed.some((f: string) => sameName(f, "résumé.md")));
});

test("paths: a repo under a non-ASCII directory, in NFD on disk, is found as it is on disk and compares equal to NFC", (t) => {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const dir = join(tempDir(t), "répö");

  mkdirSync(dir);
  makeRepo(dir, env, "git@github.com:o/r.git");

  const sub = join(dir, "sub dir");

  mkdirSync(sub);

  const r = lth(sub, env, "git");

  assert.equal(r.code, 0);
  assert.equal(r.json.data.root, dir);
  assert.ok(existsSync(r.json.data.root));
  assert.ok(sameName(r.json.data.root, join(dir.slice(0, dir.lastIndexOf("/")), "répö")));

  const wt = join(tempDir(t), "wörk tree");

  git(dir, env, "worktree", "add", "-q", wt, "-b", "w");

  const fromWt = lth(wt, env, "git").json.data;

  assert.equal(fromWt.mainWorktree, dir);
  assert.equal(fromWt.root, wt);
});

test("cli: unknown options and options without values are refused before anything runs", (t) => {
  const { env, clone } = upstreamAndClone(t);
  const unknown = lth(clone, env, "git", "--nope");

  assert.equal(unknown.code, 1);
  assert.match(unknown.json.error ?? "", /unknown option --nope/);
  assert.match(unknown.json.hint ?? "", /lth git/);
  assert.equal(lth(clone, env, "git", "--base").code, 1);
  assert.equal(lth(clone, env, "repo", "--force").code, 1);
});

test("review 1: a top directory whose name ends in a space keeps it", (t) => {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const dir = join(tempDir(t), "proj ");

  mkdirSync(dir);
  makeRepo(dir, env, "git@github.com:o/r.git");

  const r = lth(dir, env, "git").json.data;

  assert.equal(r.root, dir);
  assert.equal(r.mainWorktree, dir);
});

test("review 2: the repo's core.sshCommand is used to ask the remote", (t) => {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const repo = makeRepo(tempDir(t), env, "ssh://git@example.invalid/x/y.git");
  const mark = join(tempDir(t), "used");
  const fake = join(tempDir(t), "fake-ssh");

  writeFileSync(fake, `#!/bin/sh\necho "$@" > '${mark}'\nexit 1\n`, { mode: 0o755 });
  git(repo, env, "config", "core.sshCommand", fake);
  lth(repo, env, "git");
  assert.ok(existsSync(mark), "core.sshCommand ran");
  assert.match(readFileSync(mark, "utf8"), /BatchMode=yes/);
});

test("review 2: a base named as origin/<branch> is the remote branch", (t) => {
  const { env, clone } = upstreamAndClone(t);
  const r = lth(clone, env, "git", "--base", "origin/main");

  assert.equal(r.code, 0);
  assert.equal(r.json.data.base, "main");
});

test("review 2: extra arguments are refused", (t) => {
  const { env, clone } = upstreamAndClone(t);

  for (const args of [
    ["git", "develop"],
    ["repo", "extra"],
    ["doctor", "x"],
    ["help", "x"],
  ]) {
    const r = lth(clone, env, ...args);

    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.json.error ?? "", /unexpected argument/);
  }
});

test("review 2: lth repo keeps a top directory name ending in a space", (t) => {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const dir = join(tempDir(t), "proj ");

  mkdirSync(dir);
  makeRepo(dir, env);
  assert.equal(lth(dir, env, "repo").json.data.root, dir);
});

test("review 3: a tag named like the branch does not change the branch's name", (t) => {
  const { env, clone } = upstreamAndClone(t);

  git(clone, env, "checkout", "-q", "-b", "v1");
  git(clone, env, "tag", "v1");

  assert.equal(lth(clone, env, "git").json.data.branch, "v1");
});

test("review 3: a local branch called origin/<x> does not hide origin/HEAD", (t) => {
  const { env, clone } = upstreamAndClone(t, "trunk");

  git(clone, env, "branch", "origin/trunk");

  const r = lth(clone, env, "git").json.data;

  assert.equal(r.base, "trunk");
  assert.equal(r.baseSource, "origin/HEAD");
});

test("review 3: an HTTP remote that stalls leaves no git process behind", async (t) => {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => sockets.add(socket));

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });

  const port = (server.address() as AddressInfo).port;
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const repo = makeRepo(tempDir(t), env, `http://127.0.0.1:${port}/x/y.git`);

  const r = await lthAsync(repo, env, "git");

  assert.equal(r.json.data.base, "main");
  await new Promise((done) => setTimeout(done, 300));

  const left = spawnSync("pgrep", ["-f", `127.0.0.1:${port}`], { encoding: "utf8" }).stdout.trim();

  assert.equal(left, "", "no git helper left");
});
