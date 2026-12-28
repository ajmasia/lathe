import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { messageOf, messageProblem } from "../src/commitmsg.ts";
import { setValue, updateRepoConfig } from "../src/config.ts";
import { claude } from "../src/agent/claude.ts";
import { preTool } from "../src/hook.ts";
import { withEnv } from "./harness.ts";
import { git, isolatedEnv, makeRepo, tempDir } from "./helpers.ts";

const bin = join(import.meta.dirname, "..", "bin", "lth.js");
const LIMITS = { subjectMax: 72, bodyMaxLines: 10 };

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

  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, env, "add", "a.txt");

  return { home, env, repo };
}

const input = (repo: string, command: string) =>
  JSON.stringify({ hook_event_name: "PreToolUse", cwd: repo, tool_name: "Bash", tool_input: { command } });

function answer(stdout: string) {
  const out = stdout.trim() ? JSON.parse(stdout) : {};

  return {
    decision: out.hookSpecificOutput?.permissionDecision as string | undefined,
    reason: (out.hookSpecificOutput?.permissionDecisionReason ?? "") as string,
  };
}

/** The hook as the agent runs it, for a Bash call in `repo`. */
function bashProcess(env: NodeJS.ProcessEnv, repo: string, command: string) {
  return answer(spawnSync(process.execPath, [bin, "hook", "pre-tool"], { input: input(repo, command), env, encoding: "utf8" }).stdout);
}

/** The hook's answer in-process, with process.env exactly `env` meanwhile. */
function bash(env: NodeJS.ProcessEnv, repo: string, command: string) {
  return answer(withEnv(env, () => preTool(claude, JSON.parse(input(repo, command)))).stdout);
}

const long = "feat(gate): " + "x".repeat(70);

test("a subject within the limit, with or without a brief body, is fine", () => {
  assert.equal(messageProblem("feat(gate): short subject", LIMITS), undefined);
  assert.equal(messageProblem("feat(gate): short subject\n\nWhy, in one line.\n", LIMITS), undefined);
  assert.equal(messageProblem("x".repeat(72), LIMITS), undefined);
});

test("a subject over the limit is refused with its length and how to shorten it", () => {
  const problem = messageProblem(long, LIMITS) ?? "";

  assert.match(problem, /82 characters/);
  assert.match(problem, /72/);
  assert.match(problem, /shorter subject[^]*body/);
});

test("a body not separated from the subject by a blank line is refused", () => {
  assert.match(messageProblem("feat: a\nmore here", LIMITS) ?? "", /blank line/);
});

test("a body over the line limit is refused, asking for a brief one", () => {
  const body = Array.from({ length: 11 }, (_, i) => `line ${i}`).join("\n");

  assert.match(messageProblem(`feat: a\n\n${body}`, LIMITS) ?? "", /11 lines[^]*brief/);
  assert.equal(messageProblem(`feat: a\n\n${body.split("\n").slice(1).join("\n")}`, LIMITS), undefined);
});

test("the message is read as git builds it: several -m are paragraphs, -F reads the file, none is unknown", (t) => {
  const dir = tempDir(t);

  writeFileSync(join(dir, "msg.txt"), "feat: from a file\n\nWhy.\n");

  assert.equal(messageOf(dir, ["-m", "feat: a", "-m", "why"]), "feat: a\n\nwhy");
  assert.equal(messageOf(dir, ["--message=feat: a"]), "feat: a");
  assert.equal(messageOf(dir, ["-amfeat: a"]), "feat: a");
  assert.equal(messageOf(dir, ["-F", "msg.txt"]), "feat: from a file\n\nWhy.\n");
  assert.equal(messageOf(dir, ["-q", "-F", "msg.txt"]), "feat: from a file\n\nWhy.\n");
  assert.equal(messageOf(dir, ["-F", "-"], "feat: stdin\n"), "feat: stdin\n");
  assert.equal(messageOf(dir, []), undefined, "an editor");
  assert.equal(messageOf(dir, ["--amend", "--no-edit"]), undefined);
  assert.equal(messageOf(dir, ["-F", "missing.txt"]), undefined, "a file git cannot read either");
});

test("a value attached to another short option is not read as a message, and -F in a cluster is", (t) => {
  const dir = tempDir(t);

  writeFileSync(join(dir, "msg.txt"), "feat: from a file\n");

  assert.equal(messageOf(dir, ["-unormal", "-m", long]), long);
  assert.equal(messageOf(dir, ["-Smykey", "-m", "feat: a"]), "feat: a");
  assert.equal(messageOf(dir, ["-Ctmp", "-m", "feat: a"]), "feat: a");
  assert.equal(messageOf(dir, ["--author", "Ann -m", "-m", "feat: a"]), "feat: a");
  assert.equal(messageOf(dir, ["-aF", "msg.txt"]), "feat: from a file\n");
  assert.equal(messageOf(dir, ["-aFmsg.txt"]), "feat: from a file\n");
  assert.equal(messageOf(dir, ["-m", "feat: a", "--", "-m"]), "feat: a");
  assert.equal(messageOf(dir, ["--fixup", "HEAD", "-m", "a\nb"]), undefined, "the subject is another commit's");
  assert.equal(messageOf(dir, ["--squash=HEAD", "-m", long]), undefined);
});

test("git's whitespace cleanup is applied before counting", () => {
  assert.equal(messageProblem("\n\nfeat: a   \n\n\n\nwhy\n\n", LIMITS), undefined);
});

test("through lth, the hook denies an agent's commit with a long subject and lets a short one through", (t) => {
  const { env, repo } = setup(t);
  const denied = bashProcess(env, repo, `git commit -m '${long}'`);

  assert.equal(denied.decision, "deny");
  assert.match(denied.reason, /82 characters/);
  assert.match(denied.reason, /Recover:/);

  assert.notEqual(bashProcess(env, repo, "git commit -m 'feat(gate): short' -m 'Why, briefly.'").decision, "deny");
});

test("the hook checks -F files, several -m and heredocs, and lets through what it cannot read", (t) => {
  const { env, repo, home } = setup(t);
  const file = join(home, "msg.txt");

  writeFileSync(file, `feat: a\n${"x".repeat(5)}\n`);

  assert.match(bash(env, repo, `git commit -F ${file}`).reason, /blank line/);

  const body = Array.from({ length: 12 }, (_, i) => `-m 'line ${i}'`).join(" ");

  assert.match(bash(env, repo, `git commit -m 'feat: a' ${body}`).reason, /12 lines/);
  assert.match(bash(env, repo, `git commit -F - <<'EOF'\n${long}\nEOF`).reason, /82 characters/);
  assert.notEqual(bash(env, repo, `git commit -F - <<-'EOF'\n\t${"x".repeat(72)}\n\tEOF`).decision, "deny", "<<- strips the tabs");
  assert.notEqual(bash(env, repo, "git commit").decision, "deny", "an editor");
  assert.match(bash(env, repo, `git commit -aF - <<'EOF'\n${long}\nEOF`).reason, /82 characters/, "-F - in a cluster");
  assert.match(bash(env, repo, `git commit -aF- <<'EOF'\n${long}\nEOF`).reason, /82 characters/);
});

test("a message in a heredoc substitution is checked as its body; other expansions are not checked", (t) => {
  const { env, repo } = setup(t);
  const sub = (body: string, delim = "'EOF'") => `git commit -m "$(cat <<${delim}\n${body}\nEOF\n)"`;

  assert.notEqual(bash(env, repo, sub("feat(gate): short\n\nWhy, briefly.")).decision, "deny");
  assert.notEqual(bash(env, repo, sub("feat(gate): short")).decision, "deny");
  assert.match(bash(env, repo, sub(long)).reason, /82 characters/);
  assert.match(bash(env, repo, sub("feat: a\nno blank line")).reason, /blank line/);
  assert.match(bash(env, repo, sub(long, "EOF")).reason, /82 characters/, "an unquoted delimiter with nothing to expand");
  assert.notEqual(bash(env, repo, sub(`${long} $HOME`, "EOF")).decision, "deny", "expanded at run time");
  assert.notEqual(bash(env, repo, `git commit -m "$SUBJECT"`).decision, "deny");
});

test("a unique prefix of a long option is read as git reads it", (t) => {
  const dir = tempDir(t);

  writeFileSync(join(dir, "msg.txt"), "feat: from a file\n");

  assert.equal(messageOf(dir, ["--mess", long]), long);
  assert.equal(messageOf(dir, ["--mes=feat: a"]), "feat: a");
  assert.equal(messageOf(dir, ["--fil", "msg.txt"]), "feat: from a file\n");
  assert.equal(messageOf(dir, ["--fix", "HEAD", "-m", long]), undefined, "--fixup");
  assert.equal(messageOf(dir, ["--f", "msg.txt", "-m", "feat: a"]), "feat: a", "ambiguous: not an option git takes");
});

test("a -F file the same command writes first is not read: what is on disk is the old message", (t) => {
  const { env, repo, home } = setup(t);
  const file = join(home, "msg.txt");

  writeFileSync(file, `${long}\n`);

  assert.notEqual(bash(env, repo, `printf 'feat: short\\n' > ${file} && git commit -F ${file}`).decision, "deny");
  assert.match(bash(env, repo, `git commit -F ${file}`).reason, /82 characters/, "a file written before is checked");
  assert.notEqual(bash(env, repo, "git commit --amend --no-edit").decision, "deny");
});

test("the limits come from the repo's config", (t) => {
  const { env, repo } = setup(t);

  withEnv(env, () =>
    updateRepoConfig("github.com/owner/repo", (doc) => {
      setValue(doc, "git.subject_max", "20");
      setValue(doc, "git.body_max_lines", "1");
    }),
  );

  assert.match(bash(env, repo, "git commit -m 'feat(gate): over twenty'").reason, /23 characters[^]*20/);
  assert.match(bash(env, repo, "git commit -m 'feat: a' -m 'one' -m 'two'").reason, /2 lines/);
  assert.notEqual(bash(env, repo, "git commit -m 'feat: a' -m 'one'").decision, "deny");
});
