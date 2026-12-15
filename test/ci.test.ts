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
