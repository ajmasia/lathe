import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const root = join(import.meta.dirname, "..");
const ci = parse(readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8")) as {
  on: { pull_request: unknown; push: { branches: string[] } };
  jobs: Record<string, { steps: { run?: string }[]; if?: string; needs?: unknown; strategy?: unknown }>;
};

test("CI is one job named test, the check branch protection requires, run on every pull request", () => {
  assert.deepEqual(Object.keys(ci.jobs), ["test"]);
  assert.equal(ci.on.pull_request, null, "no paths filter: documentation-only pull requests run it too");

  const job = ci.jobs.test!;

  assert.equal(job.if, undefined, "never skipped: a skipped required check counts as passing");
  assert.equal(job.strategy, undefined);
  assert.deepEqual(
    job.steps.flatMap((s) => (s.run ? [s.run] : [])),
    ["npm ci", "npm run typecheck", "npm run lint", "npm run test:ci"],
  );
});

test("CI runs the same files as npm test, at an explicit level for the runner's 2 CPUs", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };

  assert.equal(pkg.scripts["test:ci"]!.replace(/ --test-concurrency=\d+/, ""), pkg.scripts.test);
  assert.doesNotMatch(pkg.scripts.test!, /--test-concurrency/, "a machine with more CPUs keeps them");
});
