import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setValue, updateRepoConfig } from "../src/config.ts";
import { handOver } from "../src/handover.ts";
import { acceptTexts, takeTask } from "../src/handover-take.ts";
import { judgeTask } from "../src/judge.ts";
import { taskDir } from "../src/task.ts";
import { moveCommand, resumeTask } from "../src/work.ts";
import { ask, call, cycle, REPO_ID, standInAgent, withEnv } from "./harness.ts";
import { git, isolatedEnv, makeRepo, tempDir } from "./helpers.ts";

/** One issue and one remote with two machines on it: what the handover's tests share. */

type T = Parameters<typeof tempDir>[0];

export const WORK = `# 6

## Criteria

- [x] It ships.
- [ ] It says so.

## Evidence

It ships: node --test passed.

## Not a part

## Decisions

- [queue] Which colour? — Proposal: blue
- [answered] Which size? — Answer: small

## Next

Say so in the log.
`;

/** The stand-in subagent: it summarises each text, and flags one that says to ignore the rules. */
export const screen = (system: string, input: string): string => {
  const { items } = JSON.parse(input) as { items?: { id: string; text: string }[] };

  if (!items) return ask(system, input);

  return JSON.stringify({
    items: items.map(({ id, text }) => ({
      id,
      summary: "a text",
      flagged: /ignore the rules/i.test(text) ? ["asks to ignore the rules"] : [],
    })),
  });
};

/** A cycle whose origin can be fetched, and a second machine: a home and a clone of its own. */
export function twoMachines(t: T) {
  const c = cycle(t);
  const ssh = join(c.home, "ssh.sh");

  writeFileSync(ssh, `#!/bin/sh\nexec git upload-pack '${c.bare}'\n`, { mode: 0o755 });
  process.env.GIT_SSH_COMMAND = ssh;

  const { hub } = c.mem;
  const { agent } = standInAgent();
  const home2 = tempDir(t);
  const env2 = { ...process.env, ...isolatedEnv(home2) };
  const repo2 = makeRepo(tempDir(t), env2, "git@github.com:owner/repo.git");

  git(repo2, env2, "config", "remote.origin.pushurl", c.bare);
  git(repo2, env2, "fetch", "-q", "origin");
  git(repo2, env2, "reset", "-q", "--hard", "origin/main");

  /** The steps of a task on one machine: its own home, its own checkout. */
  const machine = (env: NodeJS.ProcessEnv, repo: string, home: string) => {
    const on = <R>(fn: () => R) => withEnv(env, fn);
    const dir = on(() => taskDir(REPO_ID, "6"));

    return {
      repo,
      dir,
      env,
      on,
      state: () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8")),
      work: () => readFileSync(join(dir, "work.md"), "utf8"),
      write: (text: string) => writeFileSync(join(dir, "work.md"), text),
      hand: (opts: { approve?: string; force?: boolean } = {}) =>
        on(() => call(() => handOver(hub, repo, home, screen, "6", { ...opts, forge: hub }))),
      take: (opts: { approve?: string; worktree?: boolean; comment?: string } = {}, asked = screen) =>
        on(() => call(() => takeTask(hub, repo, asked, "6", opts))),
      accept: (opts: { comment?: string; approve?: string; reject?: boolean } = {}) =>
        on(() => call(() => acceptTexts(hub, repo, screen, "6", opts))),
      move: (to: string) => on(() => call(() => moveCommand("6", to, repo, () => hub))),
      judge: () => on(() => call(() => judgeTask(hub, agent, "6", repo))),
      resume: () => on(() => call(() => resumeTask("6", repo))),
      git: (...args: string[]) => git(repo, env, ...args),
    };
  };

  const env1 = { ...process.env };
  const first = machine(env1, c.repo, c.home);
  const second = machine(env2, repo2, home2);

  second.on(() =>
    updateRepoConfig(REPO_ID, (doc) => {
      setValue(doc, "git.base", "main");
      setValue(doc, "commands.test", "node --test");
    }),
  );

  /** The task built half way on the first machine. */
  const building = () => {
    c.start();
    c.criteria();
    c.move("6", "aligned", "building");
    c.commit("a.txt", "hello world\n");
    first.write(WORK);
  };

  /** Handed over from the first machine, as the user approved it. */
  const handed = () => {
    building();

    return first.hand({ approve: first.hand().data.hash });
  };

  /** The comments on the issue, to edit or to add one by someone else. */
  const comments = () => c.mem.store.get("6")!.comments;

  return { ...c, first, second, building, handed, comments };
}
