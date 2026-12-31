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

test("a command that is one plain push of a branch is read from that branch only", (t) => {
  const { run, passes, stops } = twoTasks(t);

  passes(
    "git push origin clean",
    "git push -u origin clean",
    "git push --set-upstream --force-with-lease origin clean",
    "git push --force origin clean:refs/heads/other",
    "git push . clean:other",
  );
  stops("git push origin dirty", "git push origin dirty:other", "git push -u origin stacked");

  run("switch", "-q", "dirty");
  passes("git push origin clean");
  stops("git push origin dirty");
});

test("any other push is read from every branch", (t) => {
  const { stops } = twoTasks(t);

  stops(
    "git push",
    "git push origin",
    "git push origin HEAD",
    "git push origin +clean",
    "git push origin clean~1:other",
    "git push origin clean main",
    "git push origin 'clean'",
    "git push origin $BRANCH",
    "git push origin clean:$BRANCH",
    "git push {origin,dirty}",
    "git push --all origin",
    "git push --branches",
    "git push --mirror origin",
    "git push origin 'refs/heads/*'",
    "git push origin :",
    "git push origin :old",
    "git push -o ci.skip origin clean",
    "git push --atomic origin clean",
    "git -c push.default=matching push origin clean",
    "git -C . push origin clean",
    "git push origin clean # done",
    "git push origin clean\n",
    "git push origin clean && true",
    "cd . && git push origin clean",
    "git merge dirty && git push origin clean",
    "git switch dirty && git push origin clean",
    "until git push origin clean; do git merge dirty; done",
  );
});

test("a name that is not only a local branch's makes every branch be read", (t) => {
  const { run, stops } = twoTasks(t);

  run("tag", "both", "clean");
  run("branch", "both", "clean");
  run("tag", "v1", "clean");
  run("update-ref", "refs/remotes/origin/theirs", "main");
  run("update-ref", "refs/heads/HEAD", "clean");

  stops(
    "git push origin both",
    "git push origin v1",
    "git push origin gone",
    "git push origin origin/theirs",
    "git push origin refs/heads/clean",
    "git push origin HEAD",
    `git push origin ${run("rev-parse", "clean")}:other`,
  );
});

test("what the reviews found hidden in a longer command is read as every branch", (t) => {
  const { run, stops } = twoTasks(t);

  stops(
    "# don't stop\ngit merge dirty\n# now it's ready\ngit push origin clean",
    "git status # don't stop\ngit merge dirty # it's in\ngit push origin clean",
    'git commit -m "$(echo "fix #12")" && git push origin dirty',
    `git commit -m "$(cat <<'EOF'\nfix: handle "issue #330" in titles\nEOF\n)" && git push origin dirty`,
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=push.default GIT_CONFIG_VALUE_0=matching git push",
    "git commit -C dirty && git push origin clean",
  );

  run("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  run("switch", "-q", "stacked");
  stops("git push --recurse-submodules check origin", "git commit -m more && git push origin HEAD~1:refs/heads/x");

  // The merge ended by the commit brings in the token, which its own diff no longer has.
  run("switch", "-q", "dirty");
  run("rm", "-q", "a.txt");
  run("commit", "-q", "-m", "take the token out");
  run("switch", "-q", "clean");
  run("merge", "-q", "--no-commit", "--no-ff", "dirty");
  stops("git commit --no-edit && git push origin clean");
});

test("the tags a push sends are read, by name, by option or by git's settings", (t) => {
  const { run, found } = twoTasks(t);
  const message = /a GitHub token in tag v1 message/;

  run("tag", "-a", "v1", "-m", "release " + TOKEN, "main");

  for (const command of ["git push origin tag v1:v2", "git push origin --tags :old", "git push origin --follow-tags :old"]) {
    assert.match(found(command).join("\n"), message, command);
  }

  run("config", "push.followTags", "true");

  for (const command of ["git push origin :old", "git push origin clean"]) assert.match(found(command).join("\n"), message, command);
});

test("a plain push checks the name it creates, not those of the branches it leaves here", (t) => {
  const { run, found, passes } = twoTasks(t);
  const name = ["the user's identity in a branch name"];

  run("branch", "jane-roe-clean", "clean");
  run("branch", "jane-roe-main", "main");
  passes("git push origin clean", "git push origin jane-roe-clean:other");
  assert.deepEqual(found("git push origin jane-roe-main"), name, "also one whose commits are all pushed");
  assert.deepEqual(found("git push origin clean:jane-roe"), name);
});
