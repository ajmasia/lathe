import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { notes } from "../src/doctor.ts";
import type { Result } from "../src/output.ts";
import { detect } from "../src/setup.ts";
import { proposeInstructions } from "../src/setup-instructions.ts";
import { type Answer, cycle } from "./harness.ts";
import { git, isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

const AGENTS = `# shop

An online shop for second-hand books.

## Commands

- Test: \`npm test\`.

## Layout

- \`src/\`: the server.

## Conventions

- TypeScript, strict.
`;

const BRANCH = "docs/agent-instructions";

/** A repo on its base with its origin's copy of it, and the command on a body written outside it. */
function shop(t: T) {
  const c = cycle(t);
  const file = join(tempDir(t), "agents.md");

  const run = (body = AGENTS, approve?: string): Answer => {
    writeFileSync(file, body);

    return proposeInstructions(c.repo, tempDir(t), { file, approve }) as Result;
  };

  const branches = () => git(c.repo, c.env, "for-each-ref", "--format=%(refname:short)", "refs/heads");

  return { ...c, run, branches };
}

test("with neither file, setup shows both texts and only the approved hash leaves them on a branch of the base, the checkout untouched", (t) => {
  const { repo, env, run, branches } = shop(t);
  const head = git(repo, env, "rev-parse", "HEAD");
  const before = branches();

  writeFileSync(join(repo, "work in progress.txt"), "mine\n");
  git(repo, env, "add", ".");

  const status = git(repo, env, "status", "--porcelain");
  const preview = run();

  assert.equal(preview.code, 3);
  assert.deepEqual(preview.data.files, [
    { file: "AGENTS.md", text: AGENTS },
    { file: "CLAUDE.md", text: "@AGENTS.md\n" },
  ]);
  assert.equal(branches(), before, "a preview writes nothing");

  // Another text than the one shown.
  const other = run(AGENTS.replace("books", "records"), preview.data.hash);

  assert.equal(other.code, 3);
  assert.equal(branches(), before);

  const made = run(AGENTS, preview.data.hash);

  assert.equal(made.code, 0, JSON.stringify(made));
  assert.equal(made.data.branch, BRANCH);
  assert.equal(git(repo, env, "diff", "--name-status", "origin/main", BRANCH), "A\tAGENTS.md\nA\tCLAUDE.md");
  assert.equal(git(repo, env, "show", `${BRANCH}:AGENTS.md`), AGENTS.trim());
  assert.equal(git(repo, env, "show", `${BRANCH}:CLAUDE.md`), "@AGENTS.md");
  assert.equal(git(repo, env, "rev-parse", `${BRANCH}^`), git(repo, env, "rev-parse", "origin/main"));

  assert.equal(git(repo, env, "rev-parse", "HEAD"), head);
  assert.equal(git(repo, env, "status", "--porcelain"), status);
  assert.ok(!existsSync(join(repo, "AGENTS.md")));

  // A branch waiting for its pull request is neither made again nor moved.
  const tip = git(repo, env, "rev-parse", BRANCH);

  assert.equal(run(AGENTS, preview.data.hash).code, 3);
  assert.equal(git(repo, env, "rev-parse", BRANCH), tip);
});

test("a text that lacks a part, or that sends its reader to lathe, is not proposed", (t) => {
  const { run } = shop(t);

  for (const [why, body] of Object.entries({
    "no title": AGENTS.replace("# shop\n", ""),
    "not what the project is": AGENTS.replace("An online shop for second-hand books.\n", ""),
    "no commands": AGENTS.replace("## Commands", "## Other"),
    "an empty layout": AGENTS.replace("- `src/`: the server.\n", ""),
    "conventions only in a code block": AGENTS.replace("## Conventions\n\n- TypeScript, strict.", "```sh\n## Conventions\nls\n```"),
    "a lathe command": `${AGENTS}- Start a task with \`lth work start <issue>\`.\n`,
    "a lathe skill": `${AGENTS}- Use the lth-build skill.\n`,
  })) {
    const r = run(body);

    assert.equal(r.code, 1, why);
    assert.equal(r.data?.hash, undefined, why);
  }

  for (const [part, words] of [
    ["its layout", "- `src/`: the server."],
    ["what it is", "An online shop for second-hand books."],
  ] as const)
    assert.equal(run(AGENTS.replace(words, "<!-- TODO:\n\nsay it -->")).code, 1, `${part}, only in a comment`);

  assert.equal(run(AGENTS.replace("- `src/`: the server.", "### Server\n\n- `src/`")).code, 3, "a part may have parts");
});

test("a text with a secret is not proposed", (t) => {
  const { run } = shop(t);
  const r = run(`${AGENTS}- Deploy with ghp_${"a1B2".repeat(9)}\n`);

  assert.equal(r.code, 1);
  assert.equal(r.data?.hash, undefined);
});

test("instructions already there, wherever they are, are never changed and nothing is proposed over them", (t) => {
  const cases: Record<string, (repo: string, env: NodeJS.ProcessEnv) => void> = {
    "AGENTS.md": (repo) => writeFileSync(join(repo, "AGENTS.md"), "mine\n"),
    "CLAUDE.md": (repo) => writeFileSync(join(repo, "CLAUDE.md"), "mine\n"),
    "agents.md": (repo) => writeFileSync(join(repo, "agents.md"), "mine\n"),
    ".claude/CLAUDE.md": (repo) => {
      mkdirSync(join(repo, ".claude"), { recursive: true });
      writeFileSync(join(repo, ".claude", "CLAUDE.md"), "mine\n");
    },
    // A link that leads nowhere is still the user's.
    "AGENTS.md as a link": (repo) => symlinkSync("missing.md", join(repo, "AGENTS.md")),
    ".claude/CLAUDE.md through a linked folder": (repo) => {
      mkdirSync(join(repo, ".agents"));
      writeFileSync(join(repo, ".agents", "CLAUDE.md"), "mine\n");
      symlinkSync(".agents", join(repo, ".claude"));
    },
    ".claude/CLAUDE.md through a linked folder on origin's base": (repo, env) => {
      mkdirSync(join(repo, ".agents"));
      writeFileSync(join(repo, ".agents", "CLAUDE.md"), "mine\n");
      symlinkSync(".agents", join(repo, ".claude"));
      git(repo, env, "add", ".");
      git(repo, env, "commit", "-q", "-m", "docs: instructions");
      git(repo, env, "update-ref", "refs/remotes/origin/main", "HEAD");
      git(repo, env, "reset", "-q", "--hard", "HEAD^");
    },
    // Merged on the forge, not in this checkout yet.
    "AGENTS.md on origin's base": (repo, env) => {
      writeFileSync(join(repo, "AGENTS.md"), "mine\n");
      git(repo, env, "add", "AGENTS.md");
      git(repo, env, "commit", "-q", "-m", "docs: instructions");
      git(repo, env, "update-ref", "refs/remotes/origin/main", "HEAD");
      git(repo, env, "reset", "-q", "--hard", "HEAD^");
    },
  };

  for (const [name, put] of Object.entries(cases)) {
    const { repo, env, run, branches } = shop(t);
    const { hash } = run().data;

    put(repo, env);

    const status = git(repo, env, "status", "--porcelain");
    const before = branches();

    for (const r of [run(), run(AGENTS, hash)]) {
      assert.equal(r.code, 3, name);
      assert.equal(r.data.offer, false, name);
      assert.match(r.data.there.join(), new RegExp(name.split(" ")[0]!.replaceAll(".", "\\."), "i"), name);
    }

    assert.equal(branches(), before, name);
    assert.equal(git(repo, env, "status", "--porcelain"), status, name);

    if (name === "CLAUDE.md") assert.equal(readFileSync(join(repo, "CLAUDE.md"), "utf8"), "mine\n");
  }
});

test("the commit changes no entry of the base but the two it adds, whatever bytes a name has", (t) => {
  const { repo, env, run } = shop(t);

  // A name in Latin-1, which is no UTF-8: a file system may refuse it, git's index does not.
  const blob = git(repo, env, "hash-object", "-w", "--stdin");
  const entry = Buffer.concat([Buffer.from(`100644 ${blob}\tcaf`), Buffer.from([0xe9]), Buffer.from(".txt\0")]);

  spawnSync("git", ["update-index", "-z", "--index-info"], { cwd: repo, env, input: entry });
  git(repo, env, "commit", "-q", "-m", "a legacy name");
  git(repo, env, "update-ref", "refs/remotes/origin/main", "HEAD");
  assert.match(git(repo, env, "ls-tree", "--name-only", "HEAD"), /caf\\351\.txt/);

  assert.equal(run(AGENTS, run().data.hash).code, 0);
  assert.equal(git(repo, env, "diff", "--name-status", "--no-renames", "origin/main", BRANCH), "A\tAGENTS.md\nA\tCLAUDE.md");
});

test("setup detect offers the instructions in a repo already set up, and doctor notes that they are missing without failing", (t) => {
  const { repo, env, run } = shop(t);
  const note = () => notes(repo).find((n) => n.name === "agent instructions")!;

  assert.equal(detect(repo).instructions.offer, true);
  assert.equal(note().ok, false);

  run(AGENTS, run().data.hash);
  assert.equal(detect(repo).instructions.offer, false, "they wait on their branch");
  assert.match(note().detail, new RegExp(BRANCH));

  git(repo, env, "merge", "-q", BRANCH);
  assert.deepEqual(detect(repo).instructions.there, ["AGENTS.md", "CLAUDE.md"]);
  assert.equal(note().ok, true);

  git(repo, env, "rm", "-q", "AGENTS.md");
  git(repo, env, "commit", "-q", "-m", "docs: drop it");
  assert.equal(detect(repo).instructions.offer, false, "nothing over the other file");
  assert.equal(note().ok, false, "still no AGENTS.md");
});

test("without a base branch detect still answers, and nothing is committed", (t) => {
  const env = isolatedEnv(tempDir(t));
  const repo = makeRepo(tempDir(t), env);
  const file = join(tempDir(t), "agents.md");

  git(repo, env, "branch", "-m", "trunk");
  writeFileSync(file, AGENTS);

  assert.equal(detect(repo).instructions.offer, true);
  assert.equal(proposeInstructions(repo, tempDir(t), { file }).ok, false);
});

test("lth setup instructions: the preview, then the approved hash, from a folder of the repo", (t) => {
  const env = { ...isolatedEnv(tempDir(t)), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid" };
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const file = join(tempDir(t), "agents.md");
  const all = { ...env, GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };

  writeFileSync(file, AGENTS);
  mkdirSync(join(repo, "src"));

  const run = (...more: string[]) => lth(join(repo, "src"), all, "setup", "instructions", ...more);

  assert.equal(run().code, 1, "it needs the text");

  const preview = run("--body-file", file);

  assert.equal(preview.code, 3, JSON.stringify(preview.json));

  const made = run("--body-file", file, "--approve", preview.json.data.hash);

  assert.equal(made.code, 0, JSON.stringify(made.json));
  assert.equal(git(repo, env, "diff", "--name-only", "main", BRANCH), "AGENTS.md\nCLAUDE.md");
  assert.equal(lth(repo, all, "setup", "detect", "--approve", "x").code, 1, "an option of another action");
});
