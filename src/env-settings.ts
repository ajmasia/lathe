/** A repo's local environment as its `env.*` settings describe it (#227), and how it is run and taken down. */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { forget, isRecorded, stopGroup } from "./env-group.ts";
import { commandProblem, ENV_COMMANDS, urlProblem } from "./env-local.ts";
import { config } from "./inspect.ts";
import { LthError } from "./output.ts";
import type { TaskState } from "./task.ts";

export type Action = keyof typeof ENV_COMMANDS;

/** How long `up` waits for `env.status`, and any other command may take, unless the repo's config says otherwise. */
const DEFAULT_TIMEOUT_S = 120;

/** How long one run of `env.status` may take: one that blocks is asked again, and never uses up what `up` waits. */
const STATUS_TIMEOUT_S = 10;

/** How much of a command's output the answer keeps. */
const OUTPUT_LINES = 20;

/** Runs a command in a process group of its own and stops the group after it. */
const GROUP_RUN = join(import.meta.dirname, "group-run.ts");

export const tail = (text: string) => text.trimEnd().split("\n").slice(-OUTPUT_LINES).join("\n");

/** What to say of an action whose command is not set, and how to set it. */
export const missing = (action: Action): [string, string] => [
  `the repo has no ${ENV_COMMANDS[action]}`,
  `set it from the main checkout: lth config set ${ENV_COMMANDS[action]} '<command>'`,
];

/** What running one of the repo's commands came to: its exit code, null when it did not finish. */
export interface Ran {
  exit: number | null;
  timedOut: boolean;
  output: string;
}

/** The task's environment as the repo's settings describe it, every value checked to be local as it is read. */
export class Environment {
  readonly dir: string;
  readonly checkout: string;
  private readonly port: number | undefined;

  constructor(dir: string, checkout: string, task: TaskState) {
    this.dir = dir;
    this.checkout = checkout;
    this.port = task.port;
  }

  /** A setting's text with `{port}` filled in; undefined when it is not set. */
  private setting(key: string): string | undefined {
    const value = config(this.checkout, key);

    if (typeof value !== "string" || value.trim() === "") return undefined;

    if (value.includes("{port}") && this.port === undefined) {
      throw new LthError(
        `${key} uses {port}, and the task has none`,
        "a worktree gets one when it is created with worktree.port_base set (lth config set worktree.port_base <port>); or set it without {port}",
        3,
      );
    }

    return value.replaceAll("{port}", String(this.port));
  }

  private refuse(key: string, problem: string | undefined): void {
    if (problem) throw new LthError(`${key} is not run: ${problem}`, `set one for this machine: lth config set ${key} <value>`, 3);
  }

  /** `env.url`, when it is set. */
  url(): { url?: string } {
    const url = this.setting("env.url");

    if (url === undefined) return {};

    this.refuse("env.url", urlProblem(url));

    return { url };
  }

  /** The command of an action, or undefined when it is not set. */
  optional(action: Action): string | undefined {
    const key = ENV_COMMANDS[action];
    const command = this.setting(key);

    if (command !== undefined) this.refuse(key, commandProblem(command));

    return command;
  }

  /** The command of an action, refused when it is not set. */
  command(action: Action): string {
    const command = this.optional(action);

    if (command === undefined) throw new LthError(...missing(action), 3);

    return command;
  }

  timeoutMs(): number {
    const raw = config(this.checkout, "env.timeout");

    return (typeof raw === "string" && /^[1-9]\d*$/.test(raw) ? Number(raw) : DEFAULT_TIMEOUT_S) * 1000;
  }

  /** Runs `env.status` once, within a limit of its own (LTH_ENV_STATUS_TIMEOUT_MS for tests) and `left`. */
  check(command: string, left = this.timeoutMs()): Ran {
    const own = Number(process.env.LTH_ENV_STATUS_TIMEOUT_MS);

    return this.run(command, Math.min(left, own > 0 ? own : STATUS_TIMEOUT_S * 1000));
  }

  /** What the repo says of its test data; only `status` shows it. */
  testData(): { testData?: unknown } {
    const testData = config(this.checkout, "env.test_data");

    return testData === undefined || testData === null || testData === "" ? {} : { testData };
  }

  processEnv(): NodeJS.ProcessEnv {
    return { ...process.env, ...(this.port === undefined ? {} : { PORT: String(this.port) }) };
  }

  /** Runs a command to its end, or to `limit`, its output in one stream as a terminal shows it. */
  run(command: string, limit = this.timeoutMs()): Ran {
    const r = spawnSync(process.execPath, [GROUP_RUN, String(limit), "sh", "-c", `exec 2>&1\n${command}`], {
      cwd: this.checkout,
      env: this.processEnv(),
      input: "",
      encoding: "utf8",
      timeout: limit + 5000,
      maxBuffer: 256 * 1024 * 1024,
    });
    let ran: { status?: number | null; stdout?: string; timedOut?: boolean; error?: string };

    try {
      ran = JSON.parse(r.stdout) as typeof ran;
    } catch {
      ran = { error: r.error?.message ?? `the process group runner exited with ${r.status}` };
    }

    const timedOut = ran.timedOut === true || (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";

    return { exit: timedOut ? null : (ran.status ?? null), timedOut, output: tail(ran.error ?? ran.stdout ?? "") };
  }
}

/** How a run that did not pass ended, in words. */
export const why = (ran: Ran) =>
  ran.timedOut ? "did not finish in time" : `failed (${ran.exit === null ? "it did not run to its end" : `exit ${ran.exit}`})`;

/**
 * Takes the environment down: `env.down` when it is set, for what `env.up` left to another program (a container's),
 * then what still runs of what `lth env up` started. It stays recorded while `env.down` fails, as something may still run.
 */
export function takeDown(env: Environment): { stopped: boolean; ran?: Ran } {
  const command = env.optional("down");
  const ran = command === undefined ? undefined : env.run(command);
  const stopped = stopGroup(env.dir, env.checkout);

  if (ran === undefined || ran.exit === 0) forget(env.dir);

  return { stopped, ...(ran ? { ran } : {}) };
}

/** Takes down what a task's `lth env up` left up before its worktree goes; whether there was any. A failed `env.down` stops it. */
export function downBeforeRemoval(dir: string, checkout: string, task: TaskState): boolean {
  if (!isRecorded(dir)) return false;

  const { ran } = takeDown(new Environment(dir, checkout, task));

  if (ran && ran.exit !== 0)
    throw new LthError(
      `env.down ${why(ran)}, so what the task's environment left may still run: the worktree stays`,
      `take it down with lth env down ${task.issue} (or by hand, then unset it: lth config set env.down ''), then lth work done ${task.issue} again`,
      3,
      { exit: ran.exit, output: ran.output },
    );

  return true;
}
