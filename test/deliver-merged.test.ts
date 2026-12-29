import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergedDir } from "../src/paths.ts";
import { cycle, REPO_ID } from "./harness.ts";
import { git, tempDir } from "./helpers.ts";

type T = Parameters<typeof cycle>[0];

/**
 * A built, judged, reviewed and pushed task, whose test command and setup write down where they ran; `land` puts a
 * commit on the base meanwhile, as a merged pull request does.
 */
function behind(t: T, tests = "true") {
  const c = cycle(t);
  const runs = join(c.home, "runs.txt");
  const setups = join(c.home, "setups.txt");
  const checkouts = mergedDir(REPO_ID);

  c.ready();
  c.config("commands.test", `pwd >> ${runs}; ls; ${tests}`);
  c.config("worktree.setup", `pwd >> ${setups}; echo ready > prepared.txt`);

  const land = (file: string, text: string) => {
    const other = join(tempDir(t), "other");

    git(c.home, c.env, "clone", "-q", "-b", "main", c.bare, other);
    writeFileSync(join(other, file), text);
    git(other, c.env, "add", file);
    git(other, c.env, "commit", "-q", "-m", `feat: ${file}`);
    git(other, c.env, "push", "-q", "origin", "main");
    git(c.repo, c.env, "fetch", "-q", c.bare, "main:refs/remotes/origin/main");
  };

  const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);

  /** Nothing of a throwaway checkout is left, neither its folder nor git's note of it. */
  const clean = () => {
    assert.equal(existsSync(checkouts), false, "its folder is gone");
    assert.equal(git(c.repo, c.env, "worktree", "list").split("\n").length, 1, "git knows only the repo");
    assert.equal(git(c.repo, c.env, "status", "--porcelain"), "", "the repo is as it was");
  };

  return { ...c, land, clean, checkouts, runs: () => lines(runs), setups: () => lines(setups) };
}

test("a branch behind its base is tested merged with it before its preview, which says so, and a green run is reused", (t) => {
  // Both sides are there, and the setup ran first.
  const c = behind(t, "test -f a.txt && test -f landed.txt && test -f prepared.txt");

  c.land("landed.txt", "x\n");

  const preview = c.pr();

  assert.equal(preview.code, 3, JSON.stringify(preview));
  assert.ok(preview.data.hash, "a preview");
  assert.equal(preview.data.mergedWithBase.base, "main");
  assert.equal(preview.data.mergedWithBase.behind, 1);
  assert.equal(preview.data.mergedWithBase.passed, true);
  assert.equal(preview.data.mergedWithBase.reused, false);
  assert.match(preview.data.mergedWithBase.summary, /landed\.txt/);
  assert.match(preview.error ?? "", /1 commit behind main and passes its tests merged with it/);

  assert.equal(c.runs().length, 1);
  assert.deepEqual(c.setups(), c.runs(), "prepared where it was tested");
  assert.ok(c.runs()[0]!.startsWith(c.checkouts), "outside the repo");
  c.clean();

  const recorded = JSON.parse(readFileSync(join(c.dir(), "merged-run.json"), "utf8"));

  assert.equal(recorded.head, c.head());
  assert.equal(recorded.base, git(c.bare, c.env, "rev-parse", "main"));
  assert.equal(recorded.exit, 0);

  // The same branch and base: the preview again, then the user's OK, test nothing more.
  const again = c.pr();

  assert.equal(again.data.mergedWithBase.reused, true);
  assert.equal(again.data.hash, preview.data.hash);
  assert.equal(c.pr({ approve: preview.data.hash }).code, 0);
  assert.equal(c.runs().length, 1);
});

test("a branch up to date with its base runs no extra test", (t) => {
  const c = behind(t);
  const preview = c.pr();

  assert.ok(preview.data.hash, JSON.stringify(preview));
  assert.equal(preview.data.mergedWithBase, undefined);
  assert.deepEqual([...c.runs(), ...c.setups()], []);
});

test("a branch whose merge with its base fails the tests is refused before any preview, and the checkout is removed", (t) => {
  const c = behind(t, "echo fail 1 >&2; exit 2");

  c.land("landed.txt", "x\n");

  for (const n of [1, 2]) {
    const r = c.pr();

    assert.equal(r.code, 3);
    assert.equal(r.data.hash, undefined, "no preview");
    assert.equal(r.data.exit, 2);
    assert.match(r.data.summary, /fail 1/);
    assert.match(r.hint ?? "", /rebase .* onto main/);
    assert.equal(c.runs().length, n, "a red run is never reused");
    c.clean();
  }

  assert.deepEqual(c.mem.pulls, []);
});

test("a base that moved after the preview is tested again on the user's OK, and a red merge opens nothing", (t) => {
  const c = behind(t, "test ! -f breaks.txt");

  c.land("landed.txt", "x\n");

  const { hash } = c.pr().data;

  c.land("breaks.txt", "x\n");

  const r = c.pr({ approve: hash });

  assert.equal(r.code, 3, JSON.stringify(r));
  assert.equal(r.data.exit, 1);
  assert.equal(r.data.behind, 2);
  assert.deepEqual(c.mem.pulls, []);
});

test("a branch that conflicts with its base is refused before any setup or test, naming the files", (t) => {
  const c = behind(t);

  c.land("a.txt", "another greeting\n");

  const r = c.pr();

  assert.equal(r.code, 3);
  assert.equal(r.data.hash, undefined);
  assert.deepEqual(r.data.conflicts, ["a.txt"]);
  assert.match(r.error ?? "", /a\.txt/);
  assert.match(r.hint ?? "", /rebase .* onto main/);
  assert.deepEqual([...c.runs(), ...c.setups()], []);
  c.clean();
});

test("a setup that fails, or that rewrites tracked files, refuses the pull request untested, saying why", (t) => {
  const c = behind(t);

  c.land("landed.txt", "x\n");
  c.config("worktree.setup", "echo no registry; exit 4");

  const failed = c.pr();

  assert.equal(failed.code, 3);
  assert.equal(failed.data.setup.exit, 4);
  assert.match(readFileSync(failed.data.setup.log, "utf8"), /no registry/, "its log outlives the checkout");
  c.clean();

  c.config("worktree.setup", "echo rewritten >> a.txt");
  assert.match(c.pr().error ?? "", /a\.txt/);
  assert.deepEqual(c.runs(), []);
  c.clean();
});

test("without a test command, a branch behind its base is previewed with a warning that it was not tested merged", (t) => {
  const c = behind(t);

  c.land("landed.txt", "x\n");
  c.config("commands.test", "");

  const r = c.pr();

  assert.ok(r.data.hash, JSON.stringify(r));
  assert.equal(r.data.mergedWithBase, undefined);
  assert.match(r.data.warning, /not tested merged/);
  c.clean();
});

test("a warning of the merged test on the user's OK reaches the answer when the pull request opens", (t) => {
  const c = behind(t);

  c.config("commands.test", "");

  // Up to date at the preview, so it warns of nothing.
  const preview = c.pr();

  assert.equal(preview.data.warning, undefined);
  c.land("landed.txt", "x\n");

  const opened = c.pr({ approve: preview.data.hash });

  assert.equal(opened.code, 0, JSON.stringify(opened));
  assert.equal(opened.data.created, true);
  assert.match(opened.data.warning, /not tested merged/);
});

test("a branch or a task that moved while the merged tests ran on the user's OK opens nothing", (t) => {
  const c = behind(t);
  // Up to date at the preview, so the suite first runs on the OK.
  const { hash } = c.pr().data;
  const head = c.head();
  const remote = `refs/remotes/origin/${git(c.repo, c.env, "symbolic-ref", "--short", "HEAD")}`;
  const state = readFileSync(join(c.dir(), "state.json"), "utf8");

  c.land("landed.txt", "x\n");

  const moves = {
    HEAD: `git -C ${c.repo} commit -q --allow-empty -m meanwhile`,
    "the pushed branch": `git -C ${c.repo} update-ref ${remote} origin/main`,
    "the task": `sed -i.bak s/delivering/building/ ${join(c.dir(), "state.json")}`,
  };

  for (const [what, command] of Object.entries(moves)) {
    c.config("commands.test", command);

    const r = c.pr({ approve: hash });

    assert.equal(r.code, 3, `${what}: ${JSON.stringify(r)}`);
    assert.deepEqual(c.mem.pulls, [], what);
    assert.match(r.hint ?? "", /lth pr create/, what);

    git(c.repo, c.env, "reset", "-q", "--hard", head);
    git(c.repo, c.env, "update-ref", remote, head);
    writeFileSync(join(c.dir(), "state.json"), state);
  }

  // Nothing moved: the same OK opens it.
  c.config("commands.test", "true");
  assert.equal(c.pr({ approve: hash }).code, 0);
});

test("the checkout of a run that was stopped is removed by the next one of any task, and one still running is left alone", (t) => {
  const c = behind(t);
  // Over any process id the system gives.
  const dead = join(c.checkouts, "6.999999999");
  const others = join(c.checkouts, "ABC-7.999999999");
  const alive = join(c.checkouts, `8.${process.ppid}`);

  c.land("landed.txt", "x\n");
  mkdirSync(c.checkouts, { recursive: true });

  for (const path of [dead, others, alive]) git(c.repo, c.env, "worktree", "add", "-q", "--detach", path);

  assert.ok(c.pr().data.hash);
  assert.equal(existsSync(dead), false);
  assert.equal(existsSync(others), false, "another task's too");
  assert.equal(existsSync(alive), true);
});
