import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkOutbound } from "../src/outbound.ts";
import { withEnv } from "./harness.ts";
import { git, isolatedEnv, makeRepo, tempDir } from "./helpers.ts";

const TOKEN = "ghp_" + "Ab3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6";

type T = Parameters<typeof tempDir>[0];

/**
 * A repo on `clean`, a task branch with nothing to find, beside `dirty`, whose last commit but one holds a token,
 * and `stacked`, a clean commit on top of `dirty`. No remote has any of them.
 */
function twoTasks(t: T) {
  const home = tempDir(t);
  const gitconfig = join(home, ".gitconfig");

  writeFileSync(gitconfig, "[user]\n\tname = Jane Roe\n\temail = jane@example.org\n[commit]\n\tgpgsign = false\n");

  const env: NodeJS.ProcessEnv = { ...isolatedEnv(home), GIT_CONFIG_GLOBAL: gitconfig };

  mkdirSync(join(home, "repo"));

  const repo = makeRepo(join(home, "repo"), env, "git@github.com:owner/repo.git");
  const run = (...args: string[]) => git(repo, env, ...args);

  const commit = (file: string, text: string) => {
    writeFileSync(join(repo, file), text);
    run("add", file);
    run("commit", "-q", "-m", `add ${file}`);
  };

  run("update-ref", "refs/remotes/origin/main", "main");
  run("switch", "-q", "-c", "dirty");
  commit("a.txt", TOKEN + "\n");
  commit("b.txt", "b\n");
  run("switch", "-q", "-c", "stacked");
  commit("c.txt", "c\n");
  run("switch", "-q", "-c", "clean", "main");
  commit("d.txt", "d\n");

  /** The kinds of what a command would publish. */
  const found = (command: string) =>
    withEnv(env, () => checkOutbound(command, repo, home)).flatMap((o) => o.findings.map((f) => `${f.kind} in ${f.where}`));

  const passes = (...commands: string[]) => {
    for (const command of commands) assert.deepEqual(found(command), [], command);
  };

  const stops = (...commands: string[]) => {
    for (const command of commands) assert.match(found(command).join("\n"), /a GitHub token in commit/, command);
  };

  return { run, found, passes, stops };
}

test("a push that names its branches is read from those only", (t) => {
  const { run, passes, stops } = twoTasks(t);

  passes(
    "git push origin clean",
    "git push -u origin HEAD",
    "git push -o ci.skip --force-with-lease origin +clean",
    "git push origin clean:refs/heads/other",
    "git push origin refs/heads/clean main",
  );
  stops(
    "git push origin dirty",
    "git push origin +dirty",
    "git push origin dirty:other",
    "git push origin dirty~1:refs/heads/other",
    "git push origin clean dirty",
    "git push origin stacked",
  );

  run("switch", "-q", "dirty");
  passes("git push origin clean");
  stops("git push origin @");
});

test("a push of every branch or of a pattern reads them all", (t) => {
  const { stops } = twoTasks(t);

  stops(
    "git push --all origin",
    "git push --branches",
    "git push --bran",
    "git push --mirror origin",
    "git push origin 'refs/heads/*'",
    "git push origin 'refs/heads/*:refs/heads/*'",
    "git push origin :",
    "git push origin +:",
  );
});

test("a push with no refspec is read from the current branch, or from all when git's settings may send more", (t) => {
  const { run, passes, stops } = twoTasks(t);

  passes("git push", "git push origin", "git push --repo origin");

  for (const value of ["simple", "current", "upstream", "nothing"]) {
    run("config", "push.default", value);
    passes("git push");
  }

  run("config", "push.default", "matching");
  stops("git push", "git push origin");
  passes("git push origin clean");
  run("config", "--unset", "push.default");
  stops("git -c push.default=matching push");

  run("config", "remote.origin.push", "refs/heads/*:refs/heads/*");
  stops("git push");
  run("config", "--unset", "remote.origin.push");

  run("config", "remote.origin.mirror", "false");
  passes("git push");
  run("config", "remote.origin.mirror", "true");
  stops("git push");
  run("config", "--unset", "remote.origin.mirror");

  run("switch", "-q", "dirty");
  run("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  stops("git push", "git push --recurse-submodules check origin", "git push --repo origin");
});

test("whenever what a push sends is in doubt, every branch is read", (t) => {
  const { stops } = twoTasks(t);

  stops(
    "git push origin gone",
    "git push origin $BRANCH",
    "git push origin clean:$BRANCH",
    "git push $ARGS",
    'git push origin "$(git branch --show-current)"',
    "git push origin `cat branch`",
    "git push {origin,dirty}",
    "git push origin clean '#x' --all",
    "git push --some-new-option origin clean",
    "git --git-dir=.git push origin clean",
  );
});

test("a command that may bring other commits in before the push makes every branch be read", (t) => {
  const { passes, stops } = twoTasks(t);

  passes(
    "git add d.txt && git commit -m 'more' && git push origin clean",
    "cd . && git status && git log -1 && git branch --show-current && git push origin HEAD",
    "# publish it\ngit push origin clean",
    "git push origin clean && git merge dirty",
    "git push # dirty",
    "# don't merge\ngit push origin clean # it's ready",
  );
  stops(
    "git merge dirty && git push origin clean",
    "git switch dirty && git push",
    "git branch -f clean dirty; git push origin clean",
    "git push . dirty:clean && git push origin clean",
    "git sync && git push origin clean",
    "./sync.sh && git push origin clean",
    'X="$(git merge dirty)"; git push origin clean',
    // An apostrophe in a comment opens no quote.
    "# don't stop\ngit merge dirty\n# now it's ready\ngit push origin clean",
    "git status # don't stop\ngit merge dirty # it's in\ngit push origin clean",
    "# keep this \\\ngit merge dirty\ngit push origin clean",
    "git log --grep $'don\\'t'\ngit merge dirty\ngit log --grep 'x'\ngit push origin clean",
    "until git push origin clean; do git merge dirty; done",
  );
});

test("a commit that ends a merge, or whose message git writes itself, may bring in another branch", (t) => {
  const { run, passes, stops } = twoTasks(t);

  run("switch", "-q", "dirty");
  run("rm", "-q", "a.txt");
  run("commit", "-q", "-m", "take the token out");
  run("switch", "-q", "clean");

  passes("git commit --amend --no-edit && git push origin clean", "git commit -am more && git push origin clean");
  stops("git commit -C dirty~2 && git push origin clean", "git commit --no-edit && git push origin clean");

  run("merge", "-q", "--no-commit", "--no-ff", "dirty");
  passes("git push origin clean");
  stops("git commit -m merged && git push origin clean", "git -C . commit -m merged && git push origin clean");
});

test("a push that only deletes carries no commit, whatever ran before it, but the tags it sends are read", (t) => {
  const { run, found, passes, stops } = twoTasks(t);

  run("tag", "-a", "v1", "-m", TOKEN, "main");
  run("branch", "jane-roe", "dirty");

  passes(
    "git push origin :jane-roe",
    "git push origin --delete jane-roe",
    "git push -d origin v1",
    "git fetch -p && git push origin :refs/heads/jane-roe",
  );

  stops("git push origin :jane-roe dirty");

  const message = ["a GitHub token in tag v1 message"];

  assert.deepEqual(found("git push origin --tags :old"), message);
  assert.deepEqual(found("git push origin --follow-tags :old"), message);
  run("config", "push.followTags", "true");
  assert.deepEqual(found("git push origin :old"), message);
});

test("the names a push creates are checked, not those of the branches it leaves here", (t) => {
  const { run, found, passes } = twoTasks(t);
  const name = ["the user's identity in a branch name"];

  run("branch", "jane-roe-clean", "clean");
  run("branch", "jane-roe-main", "main");
  passes("git push origin clean", "git push origin jane-roe-clean:other");
  assert.deepEqual(found("git push origin jane-roe-main"), name, "also one whose commits are all pushed");
  assert.deepEqual(found("git push origin clean:jane-roe"), name);

  run("switch", "-q", "jane-roe-main");
  assert.deepEqual(found("git push origin HEAD"), name);
  assert.deepEqual(found("git push"), name);
});

test("a tag named in a push is read with its message, by any of its names", (t) => {
  const { run, found, passes, stops } = twoTasks(t);

  run("tag", "-a", "v1", "-m", "release " + TOKEN, "clean");
  run("tag", "v2", "dirty");
  run("tag", "v3", "clean");

  for (const spec of ["v1", "+v1", "tag v1", "tags/v1", "refs/tags/v1:refs/tags/v1"]) {
    assert.deepEqual(found(`git push origin ${spec}`), ["a GitHub token in tag v1 message"], spec);
  }

  stops("git push origin v2", "git push origin tag v2");
  passes("git push origin v3", "git push origin tag v3", "git push origin clean");
});
