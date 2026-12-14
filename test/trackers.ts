import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./helpers.ts";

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
