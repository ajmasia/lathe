import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const script = join(root, ".github", "scripts", "docs-only.ts");

/** Runs the CI's docs-only check on a list of changed files, one per line, as git gives them. */
const docsOnly = (files: string[]) =>
  spawnSync(process.execPath, [script], { input: files.join("\n") + (files.length > 0 ? "\n" : ""), encoding: "utf8" });

test("a change of documentation only is docs-only, by the same rule as lathe's tier 0", () => {
  assert.equal(docsOnly(["README.md", "docs/decisions/0016-v0.1-for-daily-work.md", "notes.MDX", "guide.rst"]).status, 0);
});

test("the skills and the agent's instructions are not documentation here: the suite reads them, and lathe installs them", () => {
  for (const file of ["skills/deliver/SKILL.md", "AGENTS.md", "CLAUDE.md"]) assert.equal(docsOnly(["README.md", file]).status, 1, file);
});

test("CI sees a rename by both its names, so code moved under docs/ still runs everything", () => {
  const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");

  assert.match(ci, /git diff --name-only --no-renames /);
});

test("any other file, or no file at all, runs everything", () => {
  assert.equal(docsOnly(["README.md", "src/cli.ts"]).status, 1);
  assert.equal(docsOnly(["notes.txt"]).status, 1);
  assert.equal(docsOnly([".github/workflows/ci.yml"]).status, 1);
  assert.equal(docsOnly([]).status, 1, "an empty list is not proof of docs only");
});

test("CI skips the suite only for a pull request that changes docs only, and a push to main runs everything", () => {
  const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");

  assert.match(ci, /docs-only\.ts/);
  assert.match(ci, /github\.event_name == 'pull_request'/);
  assert.doesNotMatch(ci, /run:.*\$\{\{\s*github\.(base_ref|head_ref)/, "branch names reach the shell through env, never inline");
});

test("CI runs the suite in parts at once, each at an explicit level, and the local npm test keeps node's own", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");

  assert.match(pkg.scripts["test:ci"]!, /--test-concurrency=\d+ --test-shard=\$\{SHARD:-1\/1\}/);
  assert.equal(
    pkg.scripts["test:ci"]!.replace(/ --test-concurrency=\d+ --test-shard=\S+/, ""),
    pkg.scripts.test,
    "the same files as npm test",
  );
  assert.doesNotMatch(pkg.scripts.test!, /--test-concurrency|--test-shard/, "a machine with more CPUs keeps them");
  assert.match(ci, /run: npm run test:ci/);
  assert.match(ci, /shard: \[1, 2, 3, 4, 5, 6, 7, 8\]/);
  assert.match(ci, /SHARD: \$\{\{ matrix\.shard \}\}\/8/);
});

test("the check branch protection requires is one job that waits for every part, and fails if any did not pass", () => {
  const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
  const job = ci.slice(ci.indexOf("\n  test:\n"));

  assert.match(job, /needs: \[scope, checks, tests\]/);
  assert.match(job, /if: \$\{\{ !cancelled\(\) \}\}/, "a run cancelled by a newer push reports nothing");
  assert.match(job, /\[ "\$CHECKS" = success \] && \[ "\$TESTS" = success \]/);
});
