import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agent/claude.ts";
import { setValue, updateRepoConfig } from "../src/config.ts";
import type { RawIssue } from "../src/contract.ts";
import { checkCriteria } from "../src/judge.ts";
import { done } from "../src/output.ts";
import { board } from "../src/status.ts";
import { moveCommand, startTask } from "../src/work.ts";
import { openTask, removeWorktree, type Launcher } from "../src/worktree.ts";
import { ask, call, memHub, REPO_ID, useHome } from "./harness.ts";
import { makeRepo, tempDir } from "./helpers.ts";

/** Tasks in-process with their worktrees: what the worktree, drop and start tests share. */

type T = Parameters<typeof tempDir>[0];

export const FAKE_AGENT = join(import.meta.dirname, "fixtures", "fake-agent.ts");
export const TO_DONE = ["aligned", "building", "built", "delivering", "in_review", "done"];

export const issue = (n: number, area: string): RawIssue => ({
  id: String(n),
  title: `Task ${n}`,
  url: `https://github.com/owner/repo/issues/${n}`,
  state: "open",
  author: "jroe",
  labels: ["type/feature", area],
  body: "## Criteria\n- [ ] It works.",
  comments: [],
});

/** A folder with a fake tmux that records what it was asked, and the agent's stand-in as `claude`. */
export function fakeBin(t: T) {
  const bin = join(tempDir(t), "bin");
  const tmuxLog = join(bin, "..", "tmux.log");

  mkdirSync(bin);
  // `list-panes` answers the panes in FAKE_TMUX_WINDOWS, as tmux prints them, when the file is there.
  writeFileSync(
    join(bin, "tmux"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${tmuxLog}'\n[ -n "$FAKE_TMUX_DOWN" ] && exit 1\nif [ "$1" = list-panes ] && [ -f "$FAKE_TMUX_WINDOWS" ]; then cat "$FAKE_TMUX_WINDOWS"; fi\nif [ "$1" = display-message ]; then echo "$FAKE_TMUX_SELF"; fi\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGENT}" "$@"\n`, { mode: 0o755 });

  return { bin, tmuxLog };
}

/**
 * The arguments of the first agent started in the background, from FAKE_AGENT_LOG. The log exists before its
 * line is written, so this waits for the whole line; it fails after `limit` ms without one.
 */
export function firstAgentCall(log: string, limit = 10000): string[] {
  const end = Date.now() + limit;

  for (;;) {
    const text = existsSync(log) ? readFileSync(log, "utf8") : "";
    const eol = text.indexOf("\n");

    if (eol !== -1) return JSON.parse(text.slice(0, eol)) as string[];

    if (Date.now() > end) throw new Error(`waited ${limit} ms for the first whole line of ${log}`);

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

/**
 * In-process: a repo with a GitHub origin, three issues (6 and 7 share an area) in an in-memory tracker,
 * a fake tmux and the agent's stand-in first on PATH: nothing opens in the user's own tmux.
 */
export function setup(t: T) {
  const { bin, tmuxLog } = fakeBin(t);
  const { home, env } = useHome(t, { PATH: `${bin}:${process.env.PATH}` });
  const mem = memHub([issue(6, "area/forge"), issue(7, "area/forge"), issue(8, "area/core")]);
  const repo = makeRepo(tempDir(t), env, "git@github.com:owner/repo.git");
  const worktrees = join(home, ".local", "share", "lth", "worktrees", "github.com", "owner", "repo");
  const config = (key: string, value: string) => updateRepoConfig(REPO_ID, (doc) => setValue(doc, key, value));

  process.env.FAKE_AGENT_LOG = join(home, "agent.log");
  config("git.base", "main");

  const start = (n: string, opts: { worktree?: boolean; after?: string; apart?: boolean } = {}) =>
    call(() => startTask(mem.hub, n, repo, opts.after, opts.worktree === true, opts.apart === true));
  const open = (n: string, launcher?: Launcher) => call(() => done(openTask(claude, REPO_ID, n, launcher)));
  const remove = (n: string, cwd = repo) => call(() => done(removeWorktree(cwd, REPO_ID, n)));
  const status = (local = false) => call(() => done(board(local ? undefined : mem.hub, REPO_ID, local ? undefined : () => mem.hub)));
  const move = (n: string, ...states: string[]) => states.map((s) => call(() => moveCommand(n, s, repo, () => mem.hub))).at(-1)!;

  /** Its criteria checked and moved all the way to done. */
  const toDone = (n: string) => {
    call(() => checkCriteria(mem.hub, n, repo, ask));

    return move(n, ...TO_DONE);
  };

  return { home, env, repo, worktrees, tmuxLog, mem, config, start, open, remove, status, move, toDone };
}
