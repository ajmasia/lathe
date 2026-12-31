import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

const cli = join(import.meta.dirname, "..", "src", "cli.ts");

// No test runs on the user's own home: reading a setting there would copy their old settings folder (ADR 0044).
const ownHome = realpathSync(mkdtempSync(join(tmpdir(), "lth-home-")));

process.env.HOME = ownHome;

for (const name of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"]) delete process.env[name];

process.on("exit", () => rmSync(ownHome, { recursive: true, force: true }));

/** A temporary directory removed when the test ends. */
export function tempDir(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lth-test-")));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  return dir;
}

/** An isolated environment: its own home and XDG directories, no global or system git config. */
export function isolatedEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    LANG: "C",
    // A sandbox (the judge's, ADR 0012) may let processes write only under its own temporary folder.
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  };
}

export function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env,
    encoding: "utf8",
  });

  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);

  return r.stdout.trim();
}

/** A repo with one commit, optionally with an origin remote. */
export function makeRepo(dir: string, env: NodeJS.ProcessEnv, origin?: string): string {
  git(dir, env, "init", "-q", "-b", "main");
  git(dir, env, "commit", "-q", "--allow-empty", "-m", "first");

  if (origin) git(dir, env, "remote", "add", "origin", origin);

  return dir;
}

export interface CliResult {
  code: number | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests read answers of every shape
  json: { ok: boolean; code: number; data?: any; error?: string; hint?: string };
  stderr: string;
}

export function lth(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): CliResult {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
  let json;

  try {
    json = JSON.parse(r.stdout);
  } catch {
    throw new Error(`not JSON (exit ${r.status}): ${r.stdout}\n${r.stderr}`);
  }

  return { code: r.status, json, stderr: r.stderr };
}

/** lth without blocking the event loop, for tests that serve something to it meanwhile. */
export function lthAsync(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<CliResult> {
  return new Promise((done, fail) => {
    const p = spawn(process.execPath, [cli, ...args], { cwd, env });
    let out = "";
    let err = "";

    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => {
      try {
        done({ code, json: JSON.parse(out), stderr: err });
      } catch {
        fail(new Error(`not JSON (exit ${code}): ${out}\n${err}`));
      }
    });
  });
}
