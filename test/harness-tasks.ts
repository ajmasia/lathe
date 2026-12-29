import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
 * In place of the fake tmux, one whose windows are real processes: `new-window` starts its command in a session of
 * its own and prints its pid, as tmux does with `-P -F '#{pane_pid}'`; closing a window or a pane sends SIGHUP and
 * returns at once. `split` adds a pane of the user's to a window. What is left running ends with the test.
 */
export function liveTmux(t: T, bin: string) {
  const file = join(bin, "..", "panes.tsv");
  // The test's folder may be gone already when what it left running is ended.
  const rows = () =>
    (existsSync(file) ? readFileSync(file, "utf8") : "")
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\t"));
  const started = new Set<number>();
  const plain = { ...process.env };

  delete plain.CLAUDE_PID;
  writeFileSync(file, "");
  writeFileSync(
    join(bin, "tmux"),
    `#!${process.execPath}
const { spawn } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const file = ${JSON.stringify(file)};
const args = process.argv.slice(2);
const rows = readFileSync(file, "utf8").split("\\n").filter(Boolean).map((l) => l.split("\\t"));
const save = (r) => writeFileSync(file, r.map((c) => c.join("\\t") + "\\n").join(""));
const of = (flag) => args[args.indexOf(flag) + 1];
if (args[0] === "new-window") {
  const n = rows.length + 1;
  const env = { ...process.env };
  delete env.CLAUDE_PID;
  const child = spawn("sh", ["-c", "exec " + args.at(-1)], { cwd: of("-c"), env, detached: true, stdio: "ignore" });
  child.unref();
  save([...rows, ["@" + n, of("-n"), of("-c"), "%" + n, String(child.pid)]]);
  if (args.includes("-P")) console.log(child.pid);
}
if (args[0] === "list-panes") process.stdout.write(rows.map((c) => c.join("\\t") + "\\n").join(""));
if (args[0] === "kill-window" || args[0] === "kill-pane") {
  const at = args[0] === "kill-window" ? 0 : 3;
  for (const r of rows.filter((c) => c[at] === of("-t"))) try { process.kill(-Number(r[4]), "SIGHUP"); } catch {}
  save(rows.filter((c) => c[at] !== of("-t")));
}
`,
    { mode: 0o755 },
  );
  t.after(() => {
    for (const pid of [...started, ...rows().map((r) => Number(r[4]))]) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });

  /** The pid of the only window's first pane, remembered so the test never leaves it running. */
  const session = () => {
    const pid = Number(rows()[0]![4]);

    started.add(pid);

    return pid;
  };

  /** A process of the user's in `cwd`, detached; as a pane of the first window when `pane`, its folder said as `path`. */
  const user = (cwd: string, pane = false, path = cwd) => {
    const child = spawn("sleep", ["60"], { cwd, env: plain, detached: true, stdio: "ignore" });

    child.unref();
    started.add(child.pid!);

    if (pane) appendFileSync(file, [...rows()[0]!.slice(0, 2), path, "%9", child.pid].join("\t") + "\n");

    return child.pid!;
  };

  /** The first window's only pane, now in another folder. */
  const move = (path: string) => {
    const [window, name, , ...rest] = rows()[0]!;

    writeFileSync(file, [window, name, path, ...rest].join("\t") + "\n");
  };

  return { rows, session, user, move };
}

/**
 * The arguments of the first agent started in the background, from FAKE_AGENT_LOG. The log exists before its
 * line is written, so this waits for the whole line; it fails after `limit` ms without one.
 */
export function firstAgentCall(log: string, limit = 5000): string[] {
  const end = Date.now() + limit;

  for (;;) {
    const text = existsSync(log) ? readFileSync(log, "utf8") : "";
    const eol = text.indexOf("\n");

    if (eol !== -1) return JSON.parse(text.slice(0, eol)) as string[];

    if (Date.now() > end) throw new Error("the background session wrote no line to its log");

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

  const start = (n: string, opts: { worktree?: boolean; after?: string; apart?: boolean; here?: string } = {}) =>
    call(() => startTask(mem.hub, n, opts.here ?? repo, opts.after, opts.worktree === true, opts.apart === true, opts.here !== undefined));
  const open = (n: string, launcher?: Launcher) => call(() => done(openTask(claude, REPO_ID, n, launcher)));
  const remove = (n: string, cwd = repo, stop = false) => call(() => done(removeWorktree(cwd, REPO_ID, n, claude, stop)));
  const status = (local = false) => call(() => done(board(local ? undefined : mem.hub, REPO_ID, local ? undefined : () => mem.hub)));
  const move = (n: string, ...states: string[]) => states.map((s) => call(() => moveCommand(n, s, repo, () => mem.hub))).at(-1)!;

  /** Its criteria checked and moved all the way to done. */
  const toDone = (n: string) => {
    call(() => checkCriteria(mem.hub, n, repo, ask));

    return move(n, ...TO_DONE);
  };

  return { home, env, bin, repo, worktrees, tmuxLog, mem, config, start, open, remove, status, move, toDone };
}
