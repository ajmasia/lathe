import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shapeProblems } from "../src/deliver.ts";
import { changedFiles, riskOf, riskText, withRisk } from "../src/risk.ts";
import { git, isolatedEnv, makeRepo, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

/** A repo on main, then a branch that adds `files`. */
function branch(t: T, files: string[]) {
  const home = tempDir(t);
  const env = {
    ...isolatedEnv(home),
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");

  git(repo, env, "switch", "-q", "-c", "feat/x");

  for (const f of files) {
    mkdirSync(join(repo, f, ".."), { recursive: true });
    writeFileSync(join(repo, f), "x\n");
  }

  git(repo, env, "add", ".");
  git(repo, env, "commit", "-q", "-m", "feat: x");

  return { env, repo };
}

test("the tier comes from the files: documentation only is 0, code is 1, the repo's sensitive paths are 2", (t) => {
  const docs = branch(t, ["README.md", "docs/decisions/0016.md"]);

  assert.equal(riskOf(changedFiles(docs.repo, "main"), []).tier, 0);

  const code = branch(t, ["src/agent/claude.ts", "src/risk.ts", "test/risk.test.ts", "README.md"]);
  const risk = riskOf(changedFiles(code.repo, "main"), []);

  assert.equal(risk.tier, 1);
  assert.deepEqual(risk.areas, [
    { area: "README.md", files: ["README.md"] },
    { area: "src/agent", files: ["src/agent/claude.ts"] },
    { area: "src/risk.ts", files: ["src/risk.ts"] },
    { area: "test/risk.test.ts", files: ["test/risk.test.ts"] },
  ]);

  const sensitive = riskOf(changedFiles(code.repo, "main"), ["src/agent/**", "src/guard.ts"]);

  assert.equal(sensitive.tier, 2);
  assert.match(sensitive.why, /src\/agent\/claude\.ts/);
});

test("lth's part goes under the author's Risk section, or as a new section at the end", () => {
  const part = riskText({ tier: 1, why: "code changes", areas: [{ area: "src/risk.ts", files: ["src/risk.ts"] }] });

  assert.equal(part, "**Tier 1**: code changes.\n\n- `src/risk.ts`: `src/risk.ts`");

  const theirs = "## Problem\nx\n\n## Risk\nLow: one function.\n\n## Notes\nmore\n";

  assert.equal(withRisk(theirs, part), `## Problem\nx\n\n## Risk\nLow: one function.\n\n${part}\n\n## Notes\nmore\n`);
  assert.equal(withRisk("## Problem\nx\n", part), `## Problem\nx\n\n## Risk\n\n${part}\n`);
  assert.equal(withRisk("## Problem\nx\n\n## Risk\n", part), `## Problem\nx\n\n## Risk\n\n${part}\n`);
});

test("the author no longer has to write the Risk section", () => {
  const body = "## Problem\nCloses #6\n\n## Solution\ns\n\n## Testing\nt\n\n## How to revert\nr\n";

  assert.deepEqual(shapeProblems("feat(x): y", body, "Closes #6"), []);
});
