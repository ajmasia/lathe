import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { preTool } from "../src/hook.ts";
import { withEnv } from "./harness.ts";
import { git, isolatedEnv, makeRepo, tempDir } from "./helpers.ts";

const bin = join(import.meta.dirname, "..", "bin", "lth.js");
const TOKEN = "ghp_" + "Ab3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6";

type T = Parameters<typeof tempDir>[0];

function setup(t: T) {
  const home = tempDir(t);
  const gitconfig = join(home, ".gitconfig");

  writeFileSync(gitconfig, "[user]\n\tname = Jane Roe\n\temail = jane@example.org\n[commit]\n\tgpgsign = false\n");

  const env: NodeJS.ProcessEnv = { ...isolatedEnv(home), GIT_CONFIG_GLOBAL: gitconfig };

  mkdirSync(join(home, "repo"));

  const repo = makeRepo(join(home, "repo"), env, "git@github.com:owner/repo.git");

  // The git guard refuses a commit or a push on the base branch.
  git(repo, env, "switch", "-q", "-c", "feat/x");

  return { home, env, repo };
}

const input = (repo: string, command: string) =>
  JSON.stringify({ hook_event_name: "PreToolUse", cwd: repo, tool_name: "Bash", tool_input: { command } });

/** The answer to a Bash call; `decision` is the deny, `warning` the message a let-through carries. */
function answer(status: number | null, stdout: string) {
  const out = stdout.trim() ? JSON.parse(stdout) : {};

  return {
    status,
    stdout,
    decision: out.hookSpecificOutput?.permissionDecision as string | undefined,
    reason: (out.hookSpecificOutput?.permissionDecisionReason ?? "") as string,
    warning: out.systemMessage as string | undefined,
  };
}

/** The hook as the agent runs it, for a Bash call in `repo`. */
function bashProcess(env: NodeJS.ProcessEnv, repo: string, command: string) {
  const r = spawnSync(process.execPath, [bin, "hook", "pre-tool"], { input: input(repo, command), env, encoding: "utf8" });

  return answer(r.status, r.stdout);
}

/** The hook's answer in-process, with process.env exactly `env` meanwhile. */
function bash(env: NodeJS.ProcessEnv, repo: string, command: string) {
  const r = withEnv(env, () => preTool(claude, JSON.parse(input(repo, command))));

  return answer(r.exitCode, r.stdout);
}

function stage(env: NodeJS.ProcessEnv, repo: string, file: string, text: string) {
  mkdirSync(join(repo, file, ".."), { recursive: true });
  writeFileSync(join(repo, file), text);
  git(repo, env, "add", file);
}

/** A stand-in gitleaks on PATH that exits with `code`. */
function standIn(t: T, env: NodeJS.ProcessEnv, code: number): NodeJS.ProcessEnv {
  const dir = tempDir(t);
  const file = join(dir, "gitleaks");

  writeFileSync(file, `#!/bin/sh\ncat >/dev/null\nexit ${code}\n`);
  chmodSync(file, 0o755);

  return { ...env, PATH: `${dir}:${env.PATH}` };
}

test("through lth, a commit whose staged content holds a token is denied, naming kind and place, never the value", (t) => {
  const { env, repo } = setup(t);

  stage(env, repo, "src/config.ts", "export const a = 1;\nconst t = '" + TOKEN + "';\n");

  const r = bashProcess(env, repo, "git commit -m 'add config'");

  assert.equal(r.decision, "deny");
  assert.equal(r.status, 2);
  assert.match(r.reason, /a GitHub token in src\/config\.ts:2/);
  assert.match(r.reason, /Recover:/);
  assert.ok(!r.stdout.includes(TOKEN));
});

test("through lth, a clean commit, and commands that are not commits or pushes, pass silently", (t) => {
  const { env, repo } = setup(t);

  stage(env, repo, "README.md", "# repo\n\nSee github.com/owner/repo for more.\n");

  for (const command of ["git commit -m 'add readme'", "git status", "echo git commit", "git log --grep push"]) {
    const r = bashProcess(env, repo, command);

    assert.equal(r.status, 0, command);
    assert.equal(r.stdout, "", command);
  }
});

test("the message a commit carries is checked: -m and -F", (t) => {
  const { home, env, repo } = setup(t);

  stage(env, repo, "a.txt", "a\n");
  writeFileSync(join(home, "msg.txt"), `fix: paths\n\nseen in ${home}/notes\n`);

  const named = bash(env, repo, "git commit -m 'thanks Jane Roe'");
  const filed = bash(env, repo, `git commit -F ${join(home, "msg.txt")}`);

  assert.match(named.reason, /the user's identity in the commit message/);
  assert.match(filed.reason, /a home path in the commit message/);
});

test("the user's own words, kept outside the repo, are found", (t) => {
  const { home, env, repo } = setup(t);

  mkdirSync(join(home, ".config", "lathe", "scanner"), { recursive: true });
  writeFileSync(join(home, ".config", "lathe", "scanner", "words"), "# private names\nProject Falcon\n");
  stage(env, repo, "docs/plan.md", "Notes for project falcon.\n");

  assert.match(bash(env, repo, "git commit -m plan").reason, /a word from the user's list in docs\/plan\.md:1/);
});

test("a push is checked on the commits no remote has and on their branch names", (t) => {
  const { env, repo } = setup(t);

  git(repo, env, "checkout", "-q", "-b", "fix/jane-roe-notes");
  stage(env, repo, "keys.env.ts", "export const key = '" + TOKEN + "';\n");
  git(repo, env, "commit", "-q", "-m", "keys");

  const sha = git(repo, env, "rev-parse", "--short=7", "HEAD");
  const r = bash(env, repo, "git push -u origin HEAD");

  assert.equal(r.decision, "deny");
  assert.match(r.reason, new RegExp(`a GitHub token in commit ${sha} keys\\.env\\.ts:1`));
  assert.match(r.reason, /the user's identity in a branch name/);
});

test("gitleaks, when installed, adds its findings", (t) => {
  const { env, repo } = setup(t);

  stage(env, repo, "a.txt", "nothing our patterns know\n");

  const r = bash(standIn(t, env, 3), repo, "git commit -m a");

  assert.equal(r.decision, "deny");
  assert.match(r.reason, /a secret \(gitleaks\) in a\.txt:1/);
});

test("when the scanner fails, the command goes ahead with a warning, recorded in the repo's event log", (t) => {
  const { home, env, repo } = setup(t);

  stage(env, repo, "a.txt", "a\n");

  const r = bash(standIn(t, env, 7), repo, "git commit -m a");

  assert.equal(r.status, 0);
  assert.equal(r.decision, undefined);
  assert.match(r.warning ?? "", /WARNING: lathe's outbound scanner failed/);

  const log = join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "events.jsonl");
  const event = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!);

  assert.equal(event.event, "scanner-failed");
  assert.match(event.error, /gitleaks exited with 7/);
});

test("nothing is written into the repo or its .git folder", (t) => {
  const { env, repo } = setup(t);
  const hooks = readdirSync(join(repo, ".git", "hooks")).sort();
  const config = readFileSync(join(repo, ".git", "config"), "utf8");

  stage(env, repo, "a.txt", TOKEN + "\n");
  bash(env, repo, "git commit -m a");
  bash(env, repo, "git push");

  assert.deepEqual(readdirSync(join(repo, ".git", "hooks")).sort(), hooks);
  assert.equal(readFileSync(join(repo, ".git", "config"), "utf8"), config);
  assert.equal(git(repo, env, "status", "--porcelain", "--ignored"), "A  a.txt");
  assert.ok(!existsSync(join(repo, ".lth")));
});

test("paths in cd, -C or -F are not what a commit publishes", (t) => {
  const { home, env, repo } = setup(t);

  stage(env, repo, "a.txt", "a\n");
  writeFileSync(join(home, "msg.txt"), "fix: a\n");

  for (const command of [`cd ${repo} && git commit -m ok`, `git -C ${repo} commit -m ok`, `git commit -F ${join(home, "msg.txt")}`]) {
    const r = bash(env, repo, command);

    assert.equal(r.decision, undefined, command);
  }
});

test("git add then commit in one command is checked on what the add will stage", (t) => {
  const { env, repo } = setup(t);

  writeFileSync(join(repo, "new.ts"), "const t = '" + TOKEN + "';\n");

  assert.match(bash(env, repo, "git add -A && git commit -m x").reason, /a GitHub token in new\.ts:1/);
});

test("git -C checks the repo git acts on", (t) => {
  const { home, env, repo } = setup(t);
  const other = tempDir(t);

  stage(env, repo, "a.txt", TOKEN + "\n");

  assert.match(bash(env, other, `git -C ${repo} commit -m x`).reason, /a GitHub token/);
  assert.ok(home);
});

test("commits on a detached HEAD are checked at push", (t) => {
  const { env, repo } = setup(t);

  git(repo, env, "checkout", "-q", "--detach");
  stage(env, repo, "a.txt", TOKEN + "\n");
  git(repo, env, "commit", "-q", "-m", "a");

  assert.match(bash(env, repo, "git push origin HEAD:refs/heads/fix").reason, /a GitHub token in commit/);
});

test("the allow list applies to gitleaks too", (t) => {
  const { home, env, repo } = setup(t);

  mkdirSync(join(home, ".config", "lathe", "scanner"), { recursive: true });
  writeFileSync(join(home, ".config", "lathe", "scanner", "allow"), "EXAMPLEKEY123\n");
  stage(env, repo, "a.txt", "EXAMPLEKEY123\n");

  const dir = tempDir(t);
  const file = join(dir, "gitleaks");

  writeFileSync(file, "#!/bin/sh\nif grep -q EXAMPLEKEY123; then exit 3; fi\nexit 0\n");
  chmodSync(file, 0o755);

  assert.equal(bash({ ...env, PATH: `${dir}:${env.PATH}` }, repo, "git commit -m a").decision, undefined);
});

test("git commit -a before the first commit is checked on the staged changes", (t) => {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const repo = join(home, "fresh");

  mkdirSync(repo);
  git(repo, env, "init", "-q", "-b", "main");
  stage(env, repo, "a.txt", TOKEN + "\n");

  assert.match(bash(env, repo, "git commit -am init").reason, /a GitHub token in a\.txt:1/);
});

test("the scanner's own findings deny even when gitleaks fails", (t) => {
  const { env, repo } = setup(t);

  stage(env, repo, "a.txt", TOKEN + "\n");

  const r = bash(standIn(t, env, 1), repo, "git commit -m a");

  assert.equal(r.decision, "deny");
  assert.match(r.reason, /a GitHub token in a\.txt:1/);
});

test("cd before git checks the repo cd goes to", (t) => {
  const { env, repo } = setup(t);
  const other = tempDir(t);

  stage(env, repo, "a.txt", TOKEN + "\n");

  assert.match(bash(env, other, `cd ${repo} && git commit -m x`).reason, /a GitHub token/);
});

test("git add with named files checks those files, not every untracked one", (t) => {
  const { env, repo } = setup(t);

  writeFileSync(join(repo, "notes.txt"), TOKEN + "\n");
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");

  assert.equal(bash(env, repo, "git add a.ts && git commit -m x").decision, undefined);
  assert.match(bash(env, repo, "git add notes.txt && git commit -m x").reason, /a GitHub token in notes\.txt:1/);
});

test("a remote URL given to push is not a branch name", (t) => {
  const { env, repo } = setup(t);

  assert.equal(bash(env, repo, "git push git@github.com:jane-roe/fork.git feat/x").decision, undefined);
  assert.equal(bash(env, repo, "git push https://github.com/jane-roe/fork feat/x").decision, undefined);
});

test("tags pushed are checked: their names, messages and the commits only they reach", (t) => {
  const { env, repo } = setup(t);

  git(repo, env, "tag", "-a", "v1", "-m", "release " + TOKEN);

  assert.match(bash(env, repo, "git push --follow-tags").reason, /a GitHub token in tag v1 message/);

  git(repo, env, "tag", "jane-roe-tag");

  assert.match(bash(env, repo, "git push origin jane-roe-tag").reason, /the user's identity in a tag name/);
});

test("a commit's findings deny even when a later push in the same command fails to scan", (t) => {
  const { env, repo } = setup(t);

  stage(env, repo, "a.txt", TOKEN + "\n");

  assert.match(bash(standIn(t, env, 1), repo, "git commit -m x && git push").reason, /a GitHub token in a\.txt:1/);
});

test("git add -A with a path checks only that path", (t) => {
  const { env, repo } = setup(t);

  writeFileSync(join(repo, "notes.txt"), TOKEN + "\n");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");

  assert.equal(bash(env, repo, "git add -A src && git commit -m x").decision, undefined);
});

test("a message given on stdin through a heredoc is checked", (t) => {
  const { home, env, repo } = setup(t);

  stage(env, repo, "a.txt", "a\n");

  assert.match(bash(env, repo, `git commit -F - <<'EOF'\nfix: see ${home}/notes\nEOF`).reason, /a home path in the commit message/);
});

test("push.followTags in the git config pushes tags, so they are checked", (t) => {
  const { env, repo } = setup(t);

  git(repo, env, "config", "push.followTags", "true");
  git(repo, env, "tag", "-a", "v1", "-m", "release " + TOKEN);

  assert.match(bash(env, repo, "git push").reason, /a GitHub token in tag v1 message/);
});

test("a scanner failure is logged in the repo the command acts on", (t) => {
  const { home, env, repo } = setup(t);
  const other = tempDir(t);

  stage(env, repo, "a.txt", "a\n");

  const r = bash(standIn(t, env, 7), other, `git -C ${repo} commit -m a`);

  assert.match(r.warning ?? "", /WARNING/);
  assert.ok(existsSync(join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "events.jsonl")));
});
