import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { detect } from "../src/setup.ts";
import { git, isolatedEnv, makeRepo, tempDir } from "./helpers.ts";

const skills = join(import.meta.dirname, "..", "skills");

test("lth setup detect proposes worktree.setup from the tracked lockfile of the repo's package manager", (t) => {
  const env = isolatedEnv(tempDir(t));

  const propose = (names: string[], tracked = true) => {
    const repo = makeRepo(tempDir(t), env);

    for (const name of names) writeFileSync(join(repo, name), name.endsWith(".json") ? "{}" : "");

    if (tracked) git(repo, env, "add", ".");

    const { value, from } = detect(repo).proposals.find(({ key }) => key === "worktree.setup")!;

    assert.notEqual(from, "", "it says where it came from, or why there is none");

    return value;
  };

  assert.equal(propose(["package.json", "package-lock.json"]), "npm ci");
  assert.equal(propose(["package.json", "pnpm-lock.yaml"]), "pnpm install --frozen-lockfile");
  assert.equal(propose(["package.json", "yarn.lock"]), "yarn install --frozen-lockfile");
  assert.equal(propose(["package.json", "yarn.lock", ".yarnrc.yml"]), "yarn install --immutable");
  assert.equal(propose(["package.json", "bun.lock"]), "bun install --frozen-lockfile");

  assert.equal(propose(["package.json", "package-lock.json"], false), null, "a lockfile not tracked is not in a new worktree");
  assert.equal(propose(["package.json", "package-lock.json", "yarn.lock"]), null, "two package managers: the user says which");
  assert.equal(propose(["package.json"]), null);
});

test("the setup skill proposes worktree.setup, and orchestrate reads its result instead of installing dependencies by hand", () => {
  const text = (name: string) => readFileSync(join(skills, name, "SKILL.md"), "utf8").replace(/\s+/g, " ");

  assert.match(text("setup"), /`worktree\.setup`/);
  assert.match(text("orchestrate"), /`worktree\.setup`/);
  assert.match(text("orchestrate"), /`setup\.log`/, "it says where a failed setup is read");
  assert.doesNotMatch(text("orchestrate"), /install its dependencies|npm ci/i);
});
