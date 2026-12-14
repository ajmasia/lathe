import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";

const skills = join(import.meta.dirname, "..", "skills");

type T = Parameters<typeof tempDir>[0];

function setup(t: T) {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");

  return { home, env, repo };
}

test("each skill stays under 120 lines and names itself as lathe's", () => {
  const names = readdirSync(skills);

  assert.deepEqual(names.sort(), ["grill", "setup"]);

  for (const name of names) {
    const text = readFileSync(join(skills, name, "SKILL.md"), "utf8");

    assert.ok(text.split("\n").length < 120, `${name}: ${text.split("\n").length} lines`);
    assert.match(text, new RegExp(`^---\\nname: lth-${name}\\ndescription: `));
  }
});

test("install puts the skills in the agent's user folder, in a throwaway home, and uninstall takes them away", (t) => {
  const { home, env, repo } = setup(t);
  const installed = (name: string) => join(home, ".claude", "skills", `lth-${name}`, "SKILL.md");

  const r = lth(repo, env, "install");

  assert.equal(r.code, 0);

  for (const name of ["setup", "grill"]) {
    assert.equal(readFileSync(installed(name), "utf8"), readFileSync(join(skills, name, "SKILL.md"), "utf8"));
    assert.ok(r.json.data.skills.includes(installed(name)));
  }

  assert.equal(git(repo, env, "status", "--porcelain", "--ignored"), "", "nothing in the repo");
  assert.equal(lth(repo, env, "install").json.data.changed, false, "installing again changes nothing");

  const u = lth(repo, env, "uninstall");

  assert.equal(u.code, 0);
  assert.ok(!existsSync(installed("setup")));
  assert.ok(!existsSync(installed("grill")));
});

test("a skill the user changed is left in place on uninstall, and named", (t) => {
  const { home, env, repo } = setup(t);
  const file = join(home, ".claude", "skills", "lth-grill", "SKILL.md");

  lth(repo, env, "install");
  writeFileSync(file, "mine\n");

  const u = lth(repo, env, "uninstall");

  assert.equal(readFileSync(file, "utf8"), "mine\n");
  assert.deepEqual(u.json.data.skills, [file]);
});

test("lth setup detect proposes tracker, forge, base and commands from the repo, and writes nothing", (t) => {
  const { env, repo } = setup(t);

  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node --test", lint: "eslint .", typecheck: "tsc" } }));
  git(repo, env, "add", "package.json");
  git(repo, env, "commit", "-q", "-m", "pkg");
  lth(repo, env, "config", "set", "git.base", "main");

  const r = lth(repo, env, "setup", "detect");
  const by = Object.fromEntries((r.json.data.proposals as { key: string; value: string | null }[]).map((p) => [p.key, p.value]));

  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.data.repo, "github.com/owner/repo");
  assert.deepEqual(by, {
    tracker: "github",
    forge: "github",
    "git.base": "main",
    "commands.test": "npm test",
    "commands.typecheck": "npm run typecheck",
    "commands.lint": "npm run lint",
    "commands.format": null,
  });
  assert.equal(git(repo, env, "status", "--porcelain", "--ignored"), "", "nothing in the repo");
});

test("lth setup detect says why it proposes nothing for a repo without a remote or a package", (t) => {
  const home = tempDir(t);
  const env = isolatedEnv(home);
  const repo = makeRepo(tempDir(t), env);
  const r = lth(repo, env, "setup", "detect");
  const tracker = r.json.data.proposals.find((p: { key: string }) => p.key === "tracker");
  const test = r.json.data.proposals.find((p: { key: string }) => p.key === "commands.test");

  assert.equal(tracker.value, null);
  assert.match(tracker.from, /no remote/);
  assert.equal(test.value, null);
  assert.match(test.from, /no package\.json/);
});
