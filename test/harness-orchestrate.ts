import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter } from "../src/agent/adapter.ts";
import { claude } from "../src/agent/claude.ts";
import { setValue, updateUserConfig } from "../src/config.ts";
import type { RawIssue } from "../src/contract.ts";
import { sendTo, waitFor } from "../src/orchestrate-send.ts";
import { waitStatus } from "../src/orchestrate-wait.ts";
import { done } from "../src/output.ts";
import { reportTask } from "../src/sessions.ts";
import { openTask, type Launcher } from "../src/worktree.ts";
import { startTask } from "../src/work.ts";
import { call, cycle, issueOf, REPO_ID } from "./harness.ts";
import { git, tempDir } from "./helpers.ts";

type T = Parameters<typeof tempDir>[0];

export const second = (): RawIssue => ({
  ...issueOf(),
  id: "7",
  title: "Second task",
  url: "https://github.com/owner/repo/issues/7",
  labels: ["type/feature", "area/core"],
});

/**
 * The cycle's repo with two issues (6 and 7), a fake tmux and the agent's stand-in first on PATH, and a
 * stand-in notifier as the user's `notify.command`: each call's arguments, one per line, in `notified`.
 */
export function orchestrator(t: T) {
  const c = cycle(t, [issueOf(), second()]);
  const bin = join(tempDir(t), "bin");
  const tmuxLog = join(bin, "..", "tmux.log");
  const notified = join(bin, "..", "notified.log");

  mkdirSync(bin);
  writeFileSync(
    join(bin, "tmux"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${tmuxLog}'\nif [ -n "$FAKE_TMUX_FAIL" ]; then echo "$FAKE_TMUX_FAIL" >&2; exit 1; fi\nif [ "$1" = list-panes ] && [ -f "$FAKE_TMUX_WINDOWS" ]; then cat "$FAKE_TMUX_WINDOWS"; fi\n`,
    {
      mode: 0o755,
    },
  );
  writeFileSync(join(bin, "notify"), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${notified}'\nprintf -- '--\\n' >> '${notified}'\n`, {
    mode: 0o755,
  });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  updateUserConfig((doc) => setValue(doc, "notify.command", join(bin, "notify")));

  /** The agent's adapter, its background session a process that waits a minute in the worktree. */
  const agent: AgentAdapter = { ...claude, backgroundCommand: () => [process.execPath, "-e", "setTimeout(() => {}, 60000)"] };

  const start = (issue: string) => call(() => startTask(c.mem.hub, issue, c.repo, undefined, true));
  const open = (issue: string, launcher: Launcher) => call(() => done(openTask(agent, REPO_ID, issue, launcher)));
  const wt = (issue: string): string => c.state(issue).worktree;
  const wait = (timeout = 0) => call(() => waitStatus(REPO_ID, { timeout }, () => c.mem.hub));
  /** What waits for the user, whatever milestones come with it. */
  const waits = (timeout = 0) => wait(timeout).data?.waits ?? [];

  const send = (issue: string, opts: { text?: string; ci?: boolean } = {}) => {
    const file = join(c.home, `send-${issue}.md`);

    if (opts.text !== undefined) writeFileSync(file, opts.text);

    return call(() =>
      sendTo(() => c.mem.hub, agent, c.repo, issue, { file: opts.text !== undefined ? file : undefined, ci: opts.ci === true }),
    );
  };

  const inbox = (issue: string, timeout = 0) => call(() => waitFor(wt(issue), issue, timeout));
  const notes = () => (existsSync(notified) ? readFileSync(notified, "utf8") : "");

  const commitIn = (issue: string, file: string) => {
    writeFileSync(join(wt(issue), file), `${file}\n`);
    git(wt(issue), c.env, "add", file);
    git(wt(issue), c.env, "commit", "-q", "-m", `feat(forge): ${file}`);
  };

  /** Task `issue` built in its worktree: criteria checked, a commit, moved to built with evidence. */
  const built = (issue: string) => {
    c.criteria(issue);
    commitIn(issue, `${issue}.txt`);
    c.move(issue, "aligned", "building", "built");
    writeFileSync(
      join(c.dir(issue), "work.md"),
      `# ${issue}\n\n## Criteria\n\n- [x] It ships.\n- [x] It says so.\n\n## Evidence\n\nnode --test passed.\n\n## Decisions\n\nnone\n\n## Summary\n\nIt ships, and says so.\n\n## Pull request\n\nfeat(forge): ship it\n\n## Problem\nCloses #6\n`,
    );
  };

  /** Judged and reviewed clean on its worktree's HEAD, then reported by its session. */
  const reported = (issue: string) => {
    assert.equal(c.judge({}, issue, wt(issue)).code, 0);
    assert.equal(c.review("code", [], {}, {}, issue, wt(issue)).code, 0);
    assert.equal(c.review("security", [], {}, {}, issue, wt(issue)).code, 0);
    assert.equal(call(() => reportTask(wt(issue))).code, 0);
  };

  return { ...c, tmuxLog, agent, start, open, wt, wait, waits, send, inbox, notes, commitIn, built, reported };
}
