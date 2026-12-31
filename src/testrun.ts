import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./git.ts";
import { baseRef, checkoutOf, config, taskOf } from "./inspect.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { appendEvent } from "./task.ts";

/**
 * A run of the repo's whole test command that lth itself made on a commit (ADR 0021): the judge takes
 * a green one on the HEAD it judges as the suite passing, instead of running the suite again.
 */
export interface TestRun {
  head: string;
  command: string;
  exit: number;
  /** The end of what the command printed, stdout and stderr together. */
  summary: string;
  at: string;
}

/** How much of the run's output the record keeps. */
const SUMMARY_LINES = 20;

/** How long the whole suite may take unless the repo's config says otherwise. */
const DEFAULT_TIMEOUT_S = 1800;

/** Runs a command in a process group of its own and stops the group after it. */
const GROUP_RUN = join(import.meta.dirname, "group-run.ts");

const runFile = (dir: string) => join(dir, "test-run.json");

/** How long the run may take: `test.timeout` in seconds, or LTH_TEST_TIMEOUT_MS for tests. */
function timeoutOf(cwd: string, env: NodeJS.ProcessEnv): number {
  const override = Number(env.LTH_TEST_TIMEOUT_MS);

  if (override > 0) return override;

  const raw = config(cwd, "test.timeout");
  const seconds = typeof raw === "number" || (typeof raw === "string" && /^[1-9]\d*$/.test(raw)) ? Number(raw) : DEFAULT_TIMEOUT_S;

  return seconds * 1000;
}

/** The repo's whole test command, `commands.test`, or undefined when it has none. */
export function testCommandOf(cwd: string): string | undefined {
  const command = config(cwd, "commands.test");

  return typeof command === "string" && command.trim() !== "" ? command : undefined;
}

/** What a base may hold to go into a command as it is: nothing a shell reads as code, though git allows it in a name. */
const PLAIN_REF = /^[\w./@+-]+$/;

/**
 * The command for the tests a change touches, `commands.test_changed`, with `{base}` as the ref the change's diff
 * starts from. Neither field when the repo sets none; `problem` when its base cannot be filled in.
 */
export function testChangedOf(cwd: string, base: string): { command?: string; problem?: string } {
  let command: unknown;

  try {
    command = config(cwd, "commands.test_changed");
  } catch (e) {
    // One its team shares and the user has not accepted yet: the task is told, and goes on with the whole suite.
    if (e instanceof LthError) return { problem: `${e.message}; ${e.hint}` };

    throw e;
  }

  if (typeof command !== "string" || command.trim() === "") return {};

  if (!command.includes("{base}")) return { command };

  const ref = baseRef(cwd, base);

  if (!ref) return { problem: `commands.test_changed needs the base ${base}, which is not here: fetch it` };

  if (!PLAIN_REF.test(ref))
    return { problem: `the base's name, ${ref}, has characters a shell may read as code: commands.test_changed is not used` };

  return { command: command.replaceAll("{base}", ref) };
}

/**
 * Runs the repo's whole test command in a clean checkout of a commit, within `test.timeout`: the run on its HEAD,
 * or why it counts for nothing. `again` is the command that runs it again.
 */
export function runSuite(
  checkout: string,
  command: string,
  again: string,
  env: NodeJS.ProcessEnv = process.env,
): { run: TestRun; problem?: undefined; hint?: undefined } | { run?: undefined; problem: string; hint: string } {
  const head = git(checkout, "rev-parse", "HEAD").out;
  const limit = timeoutOf(checkout, env);
  // In a process group of its own, stopped whole when it exits or runs out of time: a hung test or a
  // server it left running cannot keep lth waiting. One stream, as a terminal shows it.
  const r = spawnSync(process.execPath, [GROUP_RUN, String(limit), "sh", "-c", `exec 2>&1\n${command}`], {
    cwd: checkout,
    env,
    input: "",
    encoding: "utf8",
    timeout: limit + 5000,
    maxBuffer: 256 * 1024 * 1024,
  });
  let ran: { status?: number | null; stdout?: string; timedOut?: boolean; error?: string } = {};

  try {
    ran = JSON.parse(r.stdout) as typeof ran;
  } catch {
    ran = { error: r.error?.message ?? `the process group runner exited with ${r.status}` };
  }

  if (ran.timedOut || (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
    return {
      problem: `the test command did not finish in time (test.timeout, ${limit / 1000}s): its run is not recorded`,
      hint: `raise it with lth config set test.timeout <seconds>, or fix the hang, then ${again}`,
    };
  }

  if (ran.error !== undefined) return { problem: `the test command could not run (${ran.error})`, hint: `run it again: ${again}` };

  const after = git(checkout, "rev-parse", "HEAD").out;

  if (after !== head) {
    return {
      problem: `the test command moved HEAD from ${head.slice(0, 7)} to ${after.slice(0, 7)}: its run is not recorded`,
      hint: "look at what it committed (git log), put it back, then run it again",
    };
  }

  // A run that rewrote the commit's own files (a formatter, a snapshot update) did not test the commit.
  const rewritten = git(checkout, "diff", "--name-only", "HEAD").out;

  if (rewritten !== "") {
    return {
      problem: `the test command changed tracked files (${rewritten.split("\n").join(", ")}): its run is not recorded`,
      hint: "look at what it changed (git diff), commit it or put it back, then run it again",
    };
  }

  return {
    run: {
      head,
      command,
      exit: ran.status ?? 1,
      summary: (ran.stdout ?? "").trimEnd().split("\n").slice(-SUMMARY_LINES).join("\n"),
      at: new Date().toISOString(),
    },
  };
}

/** `lth test <issue>`: runs `commands.test` in the task's checkout and records the run in the task's folder. */
export function testTask(issue: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Result {
  const { dir, task } = taskOf(cwd, issue);
  const checkout = checkoutOf(cwd, task, "lth test");
  const command = testCommandOf(checkout);

  if (!command) return act("the repo has no test command", "set one: lth config set commands.test <command>");

  const { run, problem, hint } = runSuite(checkout, command, `lth test ${issue}`, env);

  if (!run) return act(problem, hint);

  const { head } = run;

  writeFileSync(runFile(dir), JSON.stringify(run, null, 2) + "\n", { mode: 0o600 });
  appendEvent(dir, { event: "tested", head, exit: run.exit });

  if (run.exit !== 0) {
    return act(
      `the tests failed on ${head.slice(0, 7)} (exit ${run.exit})`,
      `fix them with a test, commit, then lth test ${issue} again`,
      run,
    );
  }

  return done(run);
}

export function readTestRun(dir: string): TestRun | undefined {
  if (!existsSync(runFile(dir))) return undefined;

  try {
    return JSON.parse(readFileSync(runFile(dir), "utf8")) as TestRun;
  } catch {
    throw new LthError(`${runFile(dir)} is not valid JSON`, "only lth writes it: run lth test <issue> again");
  }
}

/** The recorded run the judge may take as the whole suite passing: green, of this command, on this HEAD. */
export function greenRunOn(dir: string, head: string, command: string | undefined): TestRun | undefined {
  const run = readTestRun(dir);

  return run && run.head === head && run.exit === 0 && command !== undefined && run.command === command ? run : undefined;
}
