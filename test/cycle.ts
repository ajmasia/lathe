import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, isolatedEnv, lth, makeRepo, tempDir } from "./helpers.ts";
import { ghState, standIns, withStandIns } from "./trackers.ts";

/** A task's whole cycle on a scratch repo, for the judge's and the review's tests. */

type T = Parameters<typeof tempDir>[0];

export const BODY = `## Problem\nCloses #6\n\nThe need.\n\n## Solution\nWhat changed.\n\n## Testing\nnpm test.\n\n## How to revert\nRevert this PR.\n\n## Risk\nTier 1.\n`;

/** A repo on GitHub (the fake) whose pushes go to a local bare repo, with issue 6 holding `criteria`. */
export function setup(t: T, criteria = ["It ships.", "It says so."]) {
  const home = tempDir(t);
  const state = { ...ghState(2), visibility: { "owner/repo": "private" } };
  const issue = state.issues["owner/repo#6"];

  issue.user = "jroe";
  issue.labels = ["type/feature", "area/forge"];
  issue.body = `## What\nx\n\n## Criteria\n${criteria.map((c) => `- [ ] ${c}`).join("\n")}\n\n## Check\ny`;
  issue.comments[0]!.body = "## Agreement\n\n- Ship it to everyone.";
  issue.comments[1]!.body = "## Agreement\n\n- Mine, the user's.";

  const s = standIns(t, state);
  const input = join(home, "agent-input.jsonl");
  const env = {
    ...withStandIns(isolatedEnv(home), s),
    FAKE_AGENT_INPUT: input,
    GIT_SSH_COMMAND: "false",
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const bare = tempDir(t);

  git(bare, env, "init", "-q", "--bare");
  // The fake gh answers a compare from what was pushed here, as GitHub does.
  Object.assign(env, { FAKE_GH_BARE: bare });
  git(repo, env, "config", "remote.origin.pushurl", bare);
  git(repo, env, "push", "-q", "origin", "main");
  git(repo, env, "fetch", "-q", bare, "main:refs/remotes/origin/main");
  lth(repo, env, "config", "set", "git.base", "main");
  lth(repo, env, "config", "set", "commands.test", "node --test");
  // Every file sensitive: a change is tier 2 and needs both lenses (#137).
  lth(repo, env, "config", "set", "risk.tier2", "**");

  const taskDir = join(home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "tasks", "6");
  const inputs = () =>
    readFileSync(input, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  return { home, env, repo, taskDir, inputs };
}

/** The task started, its criteria checked, a commit with `a.txt`, moved to built and pushed. */
export function built(t: T, criteria?: string[]) {
  const ctx = setup(t, criteria);
  const { env, repo, taskDir } = ctx;

  lth(repo, env, "work", "start", "6");
  lth(repo, env, "judge", "criteria", "6");
  writeFileSync(join(repo, "a.txt"), "hello world\n");
  git(repo, env, "add", "a.txt");
  git(repo, env, "commit", "-q", "-m", "feat(forge): a");

  for (const s of ["aligned", "building", "built"]) lth(repo, env, "work", "move", "6", s);

  writeFileSync(
    join(taskDir, "work.md"),
    "# 6\n\n## Evidence\n\nIt ships: node --test passed.\n\n## Decisions\n\nMy own reasoning, which the judge never sees.\n",
  );
  lth(repo, env, "work", "push");

  const body = join(ctx.home, "pr.md");

  writeFileSync(body, BODY);

  const review = (extra: NodeJS.ProcessEnv = {}) =>
    ["code", "security"].map((lens) => lth(repo, { ...env, ...extra }, "review", "6", "--lens", lens));
  const create = () => lth(repo, env, "pr", "create", "--title", "feat(forge): ship", "--body-file", body);

  // For the judge's tests, the review comes out clean on whatever commit the preview is made from.
  const preview = () => {
    review();

    return create();
  };

  return { ...ctx, body, review, create, preview };
}
