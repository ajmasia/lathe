import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { setValue, updateRepoConfig } from "../src/config.ts";
import { gitFacts } from "../src/gitfacts.ts";
import { repoIdentity } from "../src/identity.ts";
import { done } from "../src/output.ts";
import { nfc, sameName } from "../src/text.ts";
import { call, useHome } from "./harness.ts";
import { git, isolatedEnv, lth, lthAsync, makeRepo, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

/**
 * In-process: a home of the test's own, where asking a remote over ssh fails at once (nothing reaches
 * the network); with `ownSsh`, git asks with the ssh it would pick by itself.
 */
function home(t: T, ownSsh = false) {
  const { home: dir, env } = useHome(t);

  if (ownSsh) delete process.env.GIT_SSH_COMMAND;

  // For lth itself, the same home with nothing else set.
  return { env, cli: isolatedEnv(dir) };
}

/** `lth git` in-process. */
const facts = (cwd: string, base?: string) => call(() => done(gitFacts(cwd, base)));

function upstreamAndClone(t: T, base = "main") {
  const { env, cli } = home(t);
  const upstream = tempDir(t);

  git(upstream, env, "init", "-q", "-b", base);
  git(upstream, env, "commit", "-q", "--allow-empty", "-m", "first");

  const clone = join(tempDir(t), "clone");

  git(upstream, env, "clone", "-q", upstream, clone);

  return { env, cli, upstream, clone };
}

test("facts: root, main worktree, branch and base from a normal clone", (t) => {
  const { clone } = upstreamAndClone(t, "trunk");
  const r = facts(clone);

  assert.equal(r.code, 0);
  assert.equal(r.data.root, clone);
  assert.equal(r.data.mainWorktree, clone);
  assert.equal(r.data.branch, "trunk");
  assert.equal(r.data.base, "trunk");
  assert.equal(r.data.baseSource, "origin/HEAD");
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

  const r = facts(clone);

  assert.equal(r.data.base, "trunk");
  assert.equal(r.data.baseSource, "remote");
});

test("base: an unreachable remote does not hang and falls back to main or master", (t) => {
  const { env } = home(t, true);
  const repo = makeRepo(tempDir(t), env, "ssh://git@unreachable.invalid/x/y.git");
  const start = Date.now();
  const r = facts(repo);

  assert.ok(Date.now() - start < 15_000);
  assert.equal(r.data.base, "main");
  assert.equal(r.data.baseSource, "local");
});

test("base: the repo's config wins, and through lth --base wins over it", (t) => {
  const { env, cli, clone } = upstreamAndClone(t);

  git(clone, env, "branch", "develop");
  git(clone, env, "branch", "release");
  updateRepoConfig(repoIdentity(clone).id, (doc) => setValue(doc, "git.base", "develop"));
  assert.deepEqual([facts(clone).data.base, facts(clone).data.baseSource], ["develop", "config"]);

  const r = lth(clone, cli, "git", "--base", "release");

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.deepEqual([r.json.data.base, r.json.data.baseSource], ["release", "option"]);
});

test("review 1: a base with no branch to measure from asks to act, it is not an empty success", (t) => {
  const { clone } = upstreamAndClone(t);
  const r = facts(clone, "mian");

  assert.equal(r.code, 3);
  assert.match(r.error ?? "", /mian/);
  assert.match(r.hint ?? "", /fetch|--base/);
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

  const r = facts(clone, "base1").data;

  assert.equal(r.mergeBase, git(clone, env, "rev-parse", "base1"));
  assert.deepEqual(r.changed, ["f.txt"]);
});

test("facts: the same from a subdirectory and a linked worktree, whose main worktree is the clone", (t) => {
  const { env, clone } = upstreamAndClone(t);
  const sub = join(clone, "a", "b");

  mkdirSync(sub, { recursive: true });

  const wt = join(tempDir(t), "wt");

  git(clone, env, "worktree", "add", "-q", wt, "-b", "feature");

  const fromSub = facts(sub).data;

  assert.equal(fromSub.root, clone);
  assert.equal(fromSub.base, "main");

  const fromWt = facts(wt).data;

  assert.equal(fromWt.root, wt);
  assert.equal(fromWt.mainWorktree, clone);
  assert.equal(fromWt.branch, "feature");
  assert.equal(fromWt.base, "main");
});

test("facts: a detached HEAD has no branch", (t) => {
  const { env, clone } = upstreamAndClone(t);

  git(clone, env, "checkout", "-q", "--detach");
  assert.equal(facts(clone).data.branch, null);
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

  const r = facts(clone).data;

  assert.equal(r.mergeBase, originMain);
  assert.deepEqual(r.changed, []);
});

test("changed files: non-ASCII names come unquoted and in NFC, whatever form they were written in", (t) => {
  const { env, clone } = upstreamAndClone(t);

  git(clone, env, "checkout", "-q", "-b", "feature");
  writeFileSync(join(clone, "résumé.md"), "x\n");
  writeFileSync(join(clone, "plain.md"), "y\n");
  git(clone, env, "add", "-A");
  git(clone, env, "commit", "-q", "-m", "files");

  const r = facts(clone).data;

  assert.ok(!r.changed.some((f: string) => f.includes("\\")), "unquoted");
  assert.deepEqual(r.changed.map(nfc).sort(), ["plain.md", "résumé.md"]);
  assert.ok(r.changed.some((f: string) => sameName(f, "résumé.md")));
});

test("paths: a repo under a non-ASCII directory, in NFD on disk, is found as it is on disk and compares equal to NFC", (t) => {
  const { env } = home(t);
  const dir = join(tempDir(t), "répö");

  mkdirSync(dir);
  makeRepo(dir, env, "git@github.com:o/r.git");

  const sub = join(dir, "sub dir");

  mkdirSync(sub);

  const r = facts(sub);

  assert.equal(r.code, 0);
  assert.equal(r.data.root, dir);
  assert.ok(existsSync(r.data.root));
  assert.ok(sameName(r.data.root, join(dir.slice(0, dir.lastIndexOf("/")), "répö")));

  const wt = join(tempDir(t), "wörk tree");

  git(dir, env, "worktree", "add", "-q", wt, "-b", "w");

  const fromWt = facts(wt).data;

  assert.equal(fromWt.mainWorktree, dir);
  assert.equal(fromWt.root, wt);
});

test("cli: unknown options, options without values, empty values and extra arguments are refused before anything runs", (t) => {
  const { cli, clone } = upstreamAndClone(t);
  const unknown = lth(clone, cli, "git", "--nope");

  assert.equal(unknown.code, 1);
  assert.match(unknown.json.error ?? "", /unknown option --nope/);
  assert.match(unknown.json.hint ?? "", /lth git/);
  assert.equal(lth(clone, cli, "git", "--base").code, 1);
  assert.equal(lth(clone, cli, "repo", "--force").code, 1);
  assert.equal(lth(clone, cli, "git", "--base", "").code, 1, "an empty --base");

  for (const args of [
    ["git", "develop"],
    ["repo", "extra"],
    ["doctor", "x"],
    ["help", "x"],
  ]) {
    const r = lth(clone, cli, ...args);

    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.json.error ?? "", /unexpected argument/);
  }
});

test("review 1: a top directory whose name ends in a space keeps it, in the facts and in the repo's id", (t) => {
  const { env } = home(t);
  const dir = join(tempDir(t), "proj ");

  mkdirSync(dir);
  makeRepo(dir, env, "git@github.com:o/r.git");

  const r = facts(dir).data;

  assert.equal(r.root, dir);
  assert.equal(r.mainWorktree, dir);

  const bare = join(tempDir(t), "bare ");

  mkdirSync(bare);
  makeRepo(bare, env);
  assert.equal(repoIdentity(bare).root, bare);
});

test("review 2: the repo's core.sshCommand is used to ask the remote", (t) => {
  const { env } = home(t, true);
  const repo = makeRepo(tempDir(t), env, "ssh://git@example.invalid/x/y.git");
  const mark = join(tempDir(t), "used");
  const fake = join(tempDir(t), "fake-ssh");

  writeFileSync(fake, `#!/bin/sh\necho "$@" > '${mark}'\nexit 1\n`, { mode: 0o755 });
  git(repo, env, "config", "core.sshCommand", fake);
  facts(repo);
  assert.ok(existsSync(mark), "core.sshCommand ran");
  assert.match(readFileSync(mark, "utf8"), /BatchMode=yes/);
});

test("review 2: a base named as origin/<branch> is the remote branch", (t) => {
  const { clone } = upstreamAndClone(t);
  const r = facts(clone, "origin/main");

  assert.equal(r.code, 0);
  assert.equal(r.data.base, "main");
});

test("review 3: a tag named like the branch does not change the branch's name", (t) => {
  const { env, clone } = upstreamAndClone(t);

  git(clone, env, "checkout", "-q", "-b", "v1");
  git(clone, env, "tag", "v1");

  assert.equal(facts(clone).data.branch, "v1");
});

test("review 3: a local branch called origin/<x> does not hide origin/HEAD", (t) => {
  const { env, clone } = upstreamAndClone(t, "trunk");

  git(clone, env, "branch", "origin/trunk");

  const r = facts(clone).data;

  assert.equal(r.base, "trunk");
  assert.equal(r.baseSource, "origin/HEAD");
});

// Each waits out git's own timeout, so they wait side by side; lth runs as a process here, so the test
// can serve the remote meanwhile and see what lth leaves behind.
describe("a remote that stalls", { concurrency: true }, () => {
  test("review 1: one that accepts the connection and then stalls does not hang", async (t) => {
    const server = createServer(() => {});

    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => server.close());

    const port = (server.address() as AddressInfo).port;
    const env = isolatedEnv(tempDir(t));
    const repo = makeRepo(tempDir(t), env, `ssh://git@127.0.0.1:${port}/x/y.git`);
    const start = Date.now();
    const r = await lthAsync(repo, env, "git");

    assert.ok(Date.now() - start < 20_000, `took ${Date.now() - start} ms`);
    assert.equal(r.json.data.base, "main");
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
    const env = isolatedEnv(tempDir(t));
    const repo = makeRepo(tempDir(t), env, `http://127.0.0.1:${port}/x/y.git`);

    const r = await lthAsync(repo, env, "git");

    assert.equal(r.json.data.base, "main");
    await new Promise((done) => setTimeout(done, 300));

    const left = spawnSync("pgrep", ["-f", `127.0.0.1:${port}`], { encoding: "utf8" }).stdout.trim();

    assert.equal(left, "", "no git helper left");
  });
});
