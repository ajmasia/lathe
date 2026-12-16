import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ClickUpState } from "./fixtures/fake-clickup.ts";
import { isolatedEnv, tempDir } from "./helpers.ts";

const fixtures = join(import.meta.dirname, "fixtures");

type T = Parameters<typeof tempDir>[0];

/** A fake gh state: one issue with `comments` comments, the first by someone else. */
export function ghState(comments = 150) {
  return {
    loggedIn: true,
    login: "jroe",
    host: "github.com",
    issues: {
      "owner/repo#6": {
        number: 6,
        title: "GitHub on the contract",
        state: "open",
        user: "someone-else",
        body: "Ping @jroe\nsecond line",
        labels: ["type/feature", "area/forge"],
        comments: Array.from({ length: comments }, (_, i) => ({
          id: i + 1,
          user: i === 0 ? "someone-else" : "jroe",
          body: `comment ${i + 1}`,
          created_at: "2026-12-14T00:00:00Z",
        })),
      },
    },
  };
}

/**
 * A folder of stand-in executables to put first on PATH: `gh` (the strict fake, its state in the
 * returned file), `lth-tool-standin` and the agent's subagent command.
 */
export function standIns(t: T, state: unknown = ghState()): { bin: string; stateFile: string } {
  const bin = join(tempDir(t), "bin");
  const stateFile = join(bin, "..", "gh-state.json");

  mkdirSync(bin);
  writeFileSync(stateFile, JSON.stringify(state));

  for (const [name, script] of [
    ["gh", "fake-gh.ts"],
    ["lth-tool-standin", "standin-tool.ts"],
    // The agent's subagent, so no test ever starts the real one.
    ["claude", "fake-agent.ts"],
  ]) {
    const file = join(bin, name!);

    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${join(fixtures, script!)}" "$@"\n`);
    chmodSync(file, 0o755);
  }

  return { bin, stateFile };
}

/** An environment with the stand-ins first on PATH. */
export const withStandIns = (env: NodeJS.ProcessEnv, s: { bin: string; stateFile: string }, extra: NodeJS.ProcessEnv = {}) => ({
  ...env,
  PATH: `${s.bin}:${env.PATH}`,
  FAKE_GH_STATE: s.stateFile,
  ...extra,
});

/** A ClickUp state: task PD-7 (`86c7`) by someone else, with `comments` comments, in a list with three statuses. */
export function clickupState(comments = 30): ClickUpState {
  return {
    token: "pk_test_token",
    user: "jroe",
    userId: 1,
    workspace: "W1",
    lists: {
      L1: {
        statuses: ["to do", "in progress", "done"],
        closed: ["done"],
        space: "S1",
        members: [
          { id: 1, username: "jroe", email: "jroe@example.invalid" },
          { id: 2, username: "someone-else" },
          { id: 3, username: "Ana Pérez", email: "ana@example.invalid" },
          { id: 4, username: "Ana Pérez", email: "ana.p@example.invalid" },
        ],
      },
    },
    spaces: { S1: { tags: ["frontend", "backend", "needs review"] } },
    tasks: [
      {
        id: "86c7",
        custom_id: "PD-7",
        name: "Paste images in the page",
        url: "https://app.clickup.com/t/86c7",
        list: "L1",
        status: { status: "to do", type: "open" },
        creator: { id: 2, username: "someone-else" },
        tags: [{ name: "frontend" }],
        date_created: String(Date.UTC(2026, 10, 1)),
        markdown_description: "What to do\n\n## Criteria\n\n- [ ] A pasted image lands on the page",
        comments: Array.from({ length: comments }, (_, i) => ({
          id: String(1000 + i),
          comment_text: `comment ${i + 1}`,
          user: i === 0 ? { id: 2, username: "someone-else" } : { id: 1, username: "jroe" },
          // Two comments share each second, so paging must not lose one at a page's edge.
          date: String(Date.UTC(2026, 11, 1) + Math.floor(i / 2) * 1000),
        })),
      },
    ],
    requests: [],
  };
}

/** The fake ClickUp server, one per test file: its own process, stopped when the file's tests end. */
export async function fakeClickUp(): Promise<{ port: number; stop: () => void }> {
  const child = spawn(process.execPath, [join(fixtures, "fake-clickup.ts")], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise<number>((done, fail) => {
    child.stdout.once("data", (d: Buffer) => done(Number(d.toString().trim())));
    child.once("exit", (code) => fail(new Error(`the fake ClickUp exited: ${code}`)));
  });

  child.unref();

  return { port, stop: () => child.kill() };
}

/**
 * An environment for the ClickUp adapter: the API pointed at the fake server with this test's own state
 * file and the test's token, and an isolated home whose token file holds a different one.
 */
export function clickupEnv(t: T, port: number, state: ClickUpState = clickupState()) {
  const home = tempDir(t);
  const stateFile = join(home, "clickup-state.json");
  const env = {
    ...isolatedEnv(home),
    LTH_CLICKUP_API: `http://127.0.0.1:${port}/${encodeURIComponent(stateFile)}/api/v2/`,
    LTH_CLICKUP_TEST_TOKEN: state.token,
  };

  // The user's own token is there too, and must never reach a test server.
  mkdirSync(join(home, ".config", "lathe"), { recursive: true });
  writeFileSync(join(home, ".config", "lathe", "clickup-token"), "pk_the_users_own\n", { mode: 0o600 });
  writeFileSync(stateFile, JSON.stringify(state));

  const read = () => JSON.parse(readFileSync(stateFile, "utf8")) as ClickUpState;

  return { env, home, stateFile, read };
}
