import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./git.ts";
import { checkoutOf, config, taskOf } from "./inspect.ts";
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

const runFile = (dir: string) => join(dir, "test-run.json");

/** The repo's whole test command, `commands.test`, or undefined when it has none. */
export function testCommandOf(cwd: string): string | undefined {
  const command = config(cwd, "commands.test");

  return typeof command === "string" && command.trim() !== "" ? command : undefined;
}

/** `lth test <issue>`: runs `commands.test` in the task's checkout and records the run in the task's folder. */
export function testTask(issue: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Result {
  const { dir, task } = taskOf(cwd, issue);
  const checkout = checkoutOf(cwd, task, "lth test");
  const command = testCommandOf(checkout);

  if (!command) return act("the repo has no test command", "set one: lth config set commands.test <command>");

  const head = git(checkout, "rev-parse", "HEAD").out;
  // One stream, as a terminal shows it: the summary keeps whatever the command said last, on either.
  const r = spawnSync("sh", ["-c", `exec 2>&1\n${command}`], { cwd: checkout, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

  if (r.error) return act(`the test command could not run (${r.error.message})`, `run it again: lth test ${issue}`);

  const after = git(checkout, "rev-parse", "HEAD").out;

  if (after !== head) {
    return act(
      `the test command moved HEAD from ${head.slice(0, 7)} to ${after.slice(0, 7)}: its run is not recorded`,
      "look at what it committed (git log), put it back, then run it again",
    );
  }

  const run: TestRun = {
    head,
    command,
    exit: r.status ?? 1,
    summary: r.stdout.trimEnd().split("\n").slice(-SUMMARY_LINES).join("\n"),
    at: new Date().toISOString(),
  };

  writeFileSync(runFile(dir), JSON.stringify(run, null, 2) + "\n", { mode: 0o600 });
  appendEvent(dir, { event: "tested", head, exit: run.exit });

  if (run.exit !== 0) {
    return act(
      `the tests failed on ${head.slice(0, 7)} (exit ${run.exit}${r.signal ? `, ${r.signal}` : ""})`,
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
