import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const root = join(import.meta.dirname, "..");
const ci = parse(readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8")) as {
  on: { pull_request: unknown; schedule: { cron: string }[]; workflow_dispatch: unknown };
  jobs: Record<
    string,
    {
      steps: { run?: string; if?: string; shell?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> }[];
      if?: string;
      needs?: unknown;
      strategy?: unknown;
    }
  >;
};

test("CI is one job named test, the check branch protection requires, run on every pull request", () => {
  assert.deepEqual(Object.keys(ci.jobs), ["test"]);
  assert.equal(ci.on.pull_request, null, "no paths filter: documentation-only pull requests run it too");

  const job = ci.jobs.test!;

  assert.equal(job.if, undefined, "never skipped: a skipped required check counts as passing");
  assert.equal(job.strategy, undefined);
  assert.deepEqual(
    job.steps.flatMap((s) => (s.run ? [s.run] : [])),
    [
      "npm ci",
      "npm run typecheck",
      "npm run lint",
      'git diff --name-only --no-renames HEAD^1 HEAD | node scripts/changelog.ts check "$BRANCH"',
      "npm run test:ci",
    ],
  );
});

test("CI runs once a day on main and by hand, never on a push", () => {
  assert.deepEqual(Object.keys(ci.on).sort(), ["pull_request", "schedule", "workflow_dispatch"]);
  assert.equal(ci.on.schedule.length, 1);
  assert.match(ci.on.schedule[0]!.cron, /^\d+ \d+ \* \* \*$/, "one fixed time, every day");
});

test("CI fails a pull request that changes CHANGELOG.md off a release branch", () => {
  const steps = ci.jobs.test!.steps;
  const check = steps.find((s) => s.run?.includes("scripts/changelog.ts check"))!;

  assert.equal(steps.find((s) => s.uses?.startsWith("actions/checkout"))!.with?.["fetch-depth"], 2, "the merge commit and its base");
  assert.equal(check.if, "github.event_name == 'pull_request'");
  assert.equal(check.shell, "bash", "bash with pipefail: a failed git diff fails the step");
  assert.equal(check.env?.BRANCH, "${{ github.head_ref }}", "the branch name reaches the shell as a variable, never as code");
  assert.doesNotMatch(check.run!, /\$\{\{/);
});

test("CI runs the same files as npm test, at an explicit level for the runner's 2 CPUs", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };

  assert.equal(pkg.scripts["test:ci"]!.replace(" --test-concurrency=8", ""), pkg.scripts.test);
  assert.doesNotMatch(pkg.scripts.test!, /--test-concurrency/, "a machine with more CPUs keeps them");
});
