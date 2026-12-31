import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { setValue, updateRepoConfig } from "../src/config.ts";
import { preTool } from "../src/hook.ts";
import { repoIdentity } from "../src/identity.ts";
import { repoConfigFile } from "../src/settings.ts";
import { withEnv } from "./harness.ts";
import { git, isolatedEnv, makeRepo, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

/** Sets a repo up for lathe: the guard holds only where there is a config. */
const configure = (repo: string, env: NodeJS.ProcessEnv, key = "tracker.kind", value = "github") =>
  withEnv(env, () => updateRepoConfig(repoIdentity(repo).id, (doc) => setValue(doc, key, value)));

/** A repo set up for lathe, on `main`, its base, with a task branch `feat/x`, and what the hook answers to shell commands in it. */
function setup(t: T) {
  const home = tempDir(t);
  const env = isolatedEnv(home);

  mkdirSync(join(home, "repo", "src"), { recursive: true });

  const repo = makeRepo(join(home, "repo"), env, "git@github.com:owner/repo.git");

  git(repo, env, "branch", "feat/x");
  configure(repo, env);

  /** The reason the hook refuses `command` with; undefined when it goes through. */
  const refused = (command: string, cwd: string): string | undefined => {
    const input = { hook_event_name: "PreToolUse", cwd, tool_name: "Bash", tool_input: { command } };
    const { exitCode, stdout } = withEnv(env, () => preTool(claude, input));

    return exitCode === 0 ? undefined : JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason;
  };

  const refuses = (why: RegExp, commands: string[], cwd = repo) => {
    for (const command of commands) assert.match(refused(command, cwd) ?? "went through", why, command);
  };

  const passes = (commands: string[], cwd = repo) => {
    for (const command of commands) assert.equal(refused(command, cwd), undefined, command);
  };

  return { home, env, repo, refuses, passes, on: (branch: string) => git(repo, env, "switch", "-q", branch) };
}

test("a commit on the base branch is refused, with the command that starts a task's branch; on another it goes through", (t) => {
  const r = setup(t);

  r.refuses(/commit on main, the base branch[^]*lth work start/, [
    "git commit -m 'fix: a'",
    "git add a.txt && git commit --amend --no-edit",
    "cd src && git commit -m 'fix: a'",
    "git switch feat/x && git switch main && git commit -m 'fix: a'",
  ]);
  r.refuses(/the base branch/, [`git -C ${r.repo} commit -m 'fix: a'`, "cd ~/repo && git commit -m 'fix: a'"], r.home);

  r.on("feat/x");
  r.passes(["git commit -m 'fix: a'"]);
  r.refuses(/the base branch/, [
    "git checkout main && git commit -m 'fix: a'",
    "git checkout main 2>&1 && git merge feat/x && git push",
    "git switch main 2>/dev/null && git commit -m 'fix: a'",
    "git switch main > log && git commit -m 'fix: a'",
    "git switch main # back\ngit commit -m 'fix: a'",
  ]);
});

test("a commit after the command itself leaves the base branch goes through", (t) => {
  const r = setup(t);

  r.passes([
    "git checkout -b feat/y && git commit -m 'fix: a'",
    "git switch -c feat/y && cd src && git commit -m 'fix: a'",
    "git switch feat/x && git commit -m 'fix: a'",
    "git switch feat/x 2>&1 && git commit -m 'fix: a'",
    "git checkout --detach && git commit -m 'fix: a'",
  ]);

  writeFileSync(join(r.repo, "a.txt"), "a\n");
  r.refuses(/the base branch/, ["git checkout a.txt && git commit -m 'fix: a'", "git checkout feat/x -- a.txt && git commit -m 'fix: a'"]);
});

test("a switch not joined by && may have failed: a commit or push after it is refused when either branch is the base", (t) => {
  const r = setup(t);

  r.refuses(/commit on main, the base branch[^]*&&/, [
    "git switch feat/x; git commit -m 'fix: a'",
    "git switch feat/x\ngit commit -m 'fix: a'",
    "git switch feat/x 2>&1 | tail -3 && git commit -m 'fix: a'",
    "git switch -c feat/y && npm test; git commit -m 'fix: a'",
    "git switch feat/x; A=1 && git commit -m 'fix: a'",
    "(git switch feat/x)\ngit commit -m 'fix: a'",
    "git switch feat/x || echo no && git commit -m 'fix: a'",
    "npm test && git switch feat/x | tail && git commit -m 'fix: a'",
    "(git switch feat/x; npm test) && git commit -m 'fix: a'",
    "npm test && (git switch feat/x; true) && git commit -m 'fix: a'",
    "if test -f a; then git switch feat/x; fi && git commit -m 'fix: a'",
    "for f in a b; do git switch feat/x; done && git commit -m 'fix: a'",
  ]);
  r.refuses(/commit on main, the base branch/, ["git switch feat/x || git commit -m 'fix: a'"]);
  r.refuses(/push to main, the base branch/, [
    "git switch feat/x; git push",
    "git switch feat/x || git push",
    "git switch feat/x\ngit push",
  ]);
  r.passes([
    "git switch feat/x; git push origin feat/x",
    "git switch feat/y || git switch -c feat/y && git commit -m 'fix: a'",
    "git switch feat/x &&\n  git commit -m 'fix: a'",
    "git switch feat/x \\\n  && git commit -m 'fix: a'",
    "git switch feat/x &> log && git commit -m 'fix: a'",
    "(git switch feat/x) && git commit -m 'fix: a'",
    "git switch feat/x && TOP=$(git rev-parse HEAD) && git commit -m 'fix: a'",
    "git switch feat/x && npm test 2>&1 | tail -5 && git commit -m 'fix: a'",
    "git switch feat/x && (npm test || true) && git commit -m 'fix: a'",
    "git switch feat/x && (git add -A; git commit -m 'fix: a')",
    "git switch feat/x && { git add -A; git commit -m 'fix: a'; }",
    "git switch feat/x && N=$(ls | wc -l) && git commit -m 'fix: a'",
    "git switch feat/x && for f in a b; do echo $f; done && git commit -m 'fix: a'",
    "git switch feat/x && if true; then npm test; fi && git commit -m 'fix: a'",
  ]);

  r.on("feat/x");
  r.passes(["git switch main || git commit -m 'fix: a'"]);
  r.refuses(/the base branch/, [
    "git switch main; git commit -m 'fix: a'",
    "git switch main || git switch feat/x && git commit -m 'fix: a'",
  ]);
});

test("a cd to the home folder is followed there, also after another cd", (t) => {
  const r = setup(t);

  r.refuses(/the base branch/, ["cd /tmp && cd ~/repo && git commit -m 'fix: a'", "cd /tmp && git -C ~/repo commit -m 'fix: a'"], r.home);
  r.refuses(/the base branch/, ["cd src && cd ~ && cd repo && git commit -m 'fix: a'"]);
  r.passes(["cd ~ && git commit -m 'fix: a'"]);
});

test("every form that creates a branch is read as a switch to it, and a branch the command created can be switched to", (t) => {
  const r = setup(t);
  const forms = ["checkout -qb feat/y", "checkout -bfeat/y", "switch -qc feat/y", "switch --create=feat/y", "switch --force-create=feat/y"];

  r.passes([
    ...forms.map((form) => `git ${form} && git commit -m 'fix: a'`),
    "git branch feat/y && git switch feat/y && git commit -m 'fix: a'",
    "git branch -q feat/y main && git checkout feat/y && git commit -m 'fix: a'",
    "git switch -c feat/y && git switch main && git switch feat/y && git commit -m 'fix: a'",
  ]);
  r.refuses(/the base branch/, [
    "git branch feat/y && git commit -m 'fix: a'",
    "git branch -d feat/y && git checkout feat/y && git commit -m 'fix: a'",
  ]);

  r.on("feat/x");
  r.refuses(/the base branch/, [
    "git checkout -qB main && git commit -m 'fix: a'",
    "git switch --force-create=main && git commit -m 'fix: a'",
    "git switch -c feat/y && git switch main && git commit -m 'fix: a'",
  ]);
});

test("a dry run and a request for help go through; the same words as a value or a comment do not count", (t) => {
  const r = setup(t);

  r.passes([
    "git push -n origin main",
    "git push -fn origin main",
    "git add -f --dry-run dist",
    "git add -fn dist",
    "git commit --dry-run",
    "git commit --help",
    "git commit -a --help",
    "git push --help",
    "git push -h",
    "git add --force --help",
    "git --help commit",
  ]);
  r.refuses(/the base branch/, [
    "git commit -n -m 'fix: a'",
    "git commit -m --help",
    "git commit -am --dry-run",
    "git commit -m 'fix: a' # not a --dry-run",
    "git push -o -n origin main",
    "git switch --help feat/x && git commit -m 'fix: a'",
  ]);
  r.refuses(/ignored file/, ["git add -f -- --dry-run"]);
});

test("a push of the base branch is refused however it is named, with lth work push; another branch's goes through", (t) => {
  const r = setup(t);
  const why = /push to main, the base branch[^]*lth work push/;
  const named = [
    "git push origin main",
    "git push -u origin feat/x:main",
    "git push origin HEAD:refs/heads/main 2>&1 | tail -3",
    "git push origin feat/x main",
    "git push origin --delete main",
    "git push --all origin",
  ];
  const others = ["git push origin feat/x", "git push origin main:feat/z", "git push --tags", "git push --dry-run origin main"];

  r.refuses(why, [...named, "git push", "git push origin 2>&1", "git push origin HEAD", "git push -o ci.skip origin"]);
  r.passes(others);

  r.on("feat/x");
  r.refuses(why, named);
  r.passes([...others, "git push", "git push -u origin HEAD", "git push # not main"]);
});

test("a bare push that git would send to the base branch from another is refused", (t) => {
  const r = setup(t);

  r.on("feat/x");
  git(r.repo, r.env, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(r.repo, r.env, "branch", "-q", "--set-upstream-to=origin/main");
  r.passes(["git push"]);

  git(r.repo, r.env, "config", "push.default", "upstream");
  r.refuses(/push to main, the base branch/, ["git push"]);
});

test("a force push without lease is refused on any branch; with a lease it goes through", (t) => {
  const r = setup(t);

  r.on("feat/x");
  r.refuses(/without a lease[^]*--force-with-lease/, [
    "git push --force origin feat/x",
    "git push -uf origin feat/x",
    "git push origin +feat/x",
    "git push --force --force-with-lease",
    "git push --mirror origin",
  ]);
  r.passes(["git push --force-with-lease origin feat/x", "git push --force-with-lease=feat/x --force-if-includes origin feat/x"]);
});

test("merging a pull request is refused: the user merges; the other gh commands go through", (t) => {
  const r = setup(t);

  r.refuses(/the user merges[^]*lth pr checks/, [
    "gh pr merge 12 --squash",
    "gh -R owner/repo pr merge 12",
    "gh pr --repo owner/repo merge",
    "git status && gh pr merge --auto 12",
  ]);
  r.passes(["gh pr view 12", "gh pr list --search merge", "echo gh pr merge 12", "gh pr merge --help"]);
});

test("git add --force is refused; an add without it goes through, a file named like the option too", (t) => {
  const r = setup(t);

  r.refuses(/ignored file[^]*\.gitignore/, ["git add -f build.log", "git add --force dist", "git add -Af"]);
  r.passes(["git add -A", "git add src", "git add -- -f"]);
});

test("the base is the repo's git.base when it is set", (t) => {
  const r = setup(t);

  configure(r.repo, r.env, "git.base", "develop");
  r.passes(["git commit -m 'fix: a'", "git push origin main"]);

  git(r.repo, r.env, "switch", "-q", "-c", "develop");
  r.refuses(/commit on develop, the base branch/, ["git commit -m 'fix: a'"]);
  r.refuses(/push to develop, the base branch/, ["git push"]);
});

test("other git commands, and what the guard cannot read, go through", (t) => {
  const r = setup(t);

  r.passes([
    "git status",
    "git merge feat/x",
    "git log --grep 'git push --force'",
    "echo 'git push --force'",
    'git push origin "$BRANCH"',
    "cd \"$WORK\" && git commit -m 'fix: a'",
    "git --git-dir=/elsewhere/.git commit -m 'fix: a'",
    "git",
  ]);
  r.passes(["git commit -m 'fix: a'", "git push origin main"], r.home);
});

test("a repo's first commit goes through: there is no branch to leave yet", (t) => {
  const r = setup(t);
  const fresh = join(r.home, "fresh");

  mkdirSync(fresh);
  git(fresh, r.env, "init", "-q", "-b", "main");
  git(fresh, r.env, "remote", "add", "origin", "git@github.com:owner/fresh.git");
  configure(fresh, r.env, "git.base", "main");
  r.passes(["git commit -m 'feat: a'"], fresh);
});

test("a base the guard cannot resolve lets the command through: it fails open", (t) => {
  const r = setup(t);

  r.refuses(/the base branch/, ["git commit -m 'fix: a'"]);

  withEnv(r.env, () => writeFileSync(repoConfigFile(repoIdentity(r.repo).id), "git: [broken\n"));
  r.passes(["git commit -m 'fix: a'"]);
});

test("in a repo with no lathe config every command goes through; from there, one on a configured repo is still refused", (t) => {
  const r = setup(t);
  const notes = join(r.home, "notes");

  mkdirSync(notes);
  makeRepo(notes, r.env, "git@github.com:owner/notes.git");
  r.passes(
    [
      "git commit -m 'notes: a'",
      "git push",
      "git push --force origin main",
      "git add -f build.log",
      "gh pr merge 1",
      "cd ../notes && gh pr merge 1",
    ],
    notes,
  );
  r.refuses(/the user merges/, ["cd ../repo && gh pr merge 1"], notes);
  r.refuses(/without a lease/, [`git -C ${r.repo} push --force`], notes);
});
