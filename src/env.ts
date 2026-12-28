import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { currentTask } from "./deliver-push.ts";
import { exitOf, isRunning, logOf, startGroup, stopGroup } from "./env-group.ts";
import { commandProblem, ENV_COMMANDS, urlProblem } from "./env-local.ts";
import { git } from "./git.ts";
import { config } from "./inspect.ts";
import { act, done, fail, LthError, type Result } from "./output.ts";
import { appendEvent, type TaskState } from "./task.ts";

/** `lth env` (#227): a repo's app as it runs on this machine, brought up, checked, taken down and reset for a task. */

type Action = keyof typeof ENV_COMMANDS;

const isAction = (action: string | undefined): action is Action => action !== undefined && Object.hasOwn(ENV_COMMANDS, action);

/** How long `up` waits for `env.status`, and any other command may take, unless the repo's config says otherwise. */
const DEFAULT_TIMEOUT_S = 120;

/** How often `up` looks whether the environment answers. */
const POLL_MS = 500;

/** How much of a command's output the answer keeps. */
const OUTPUT_LINES = 20;

/** Runs a command in a process group of its own and stops the group after it. */
const GROUP_RUN = join(import.meta.dirname, "group-run.ts");

const tail = (text: string) => text.trimEnd().split("\n").slice(-OUTPUT_LINES).join("\n");

/** What to say of an action whose command is not set, and how to set it. */
const missing = (action: Action): [string, string] => [
  `the repo has no ${ENV_COMMANDS[action]}`,
  `set it from the main checkout: lth config set ${ENV_COMMANDS[action]} '<command>'`,
];

/** What running one of the repo's commands came to: its exit code, null when it did not finish. */
interface Ran {
  exit: number | null;
  timedOut: boolean;
  output: string;
}

/** The task's environment as the repo's settings describe it, every value checked to be local as it is read. */
class Environment {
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

/** The task's checkout: its worktree when it has one, else this one while the task's branch is checked out here. */
function checkoutOf(cwd: string, task: TaskState): string {
  const dir = task.worktree && existsSync(task.worktree) ? task.worktree : cwd;

  if (git(dir, "symbolic-ref", "--quiet", "--short", "HEAD").out !== task.branch)
    throw new LthError(`${task.branch} is not checked out here`, "switch to it, or run lth env from its worktree", 3);

  return git(dir, "rev-parse", "--show-toplevel").out;
}

const why = (ran: Ran) =>
  ran.timedOut
    ? "did not finish in time (env.timeout)"
    : `failed (${ran.exit === null ? "it did not run to its end" : `exit ${ran.exit}`})`;

/**
 * `lth env up|status|down|reset [<issue>]`: runs the repo's command in the task's checkout and reports its exit code
 * and the end of its output. The event log gets the action and how it ended, never a setting's value.
 */
export function envCommand(action: string | undefined, issue: string | undefined, cwd: string): Result {
  if (!isAction(action)) return fail("wrong arguments for env", "lth env up|status|down|reset [<issue>]");

  const { dir, task } = currentTask(cwd, issue);
  const env = new Environment(dir, checkoutOf(cwd, task), task);
  const result = { up, status, down, reset }[action](env);

  appendEvent(dir, { event: "env", action, ok: result.ok });

  return result;
}

function up(env: Environment): Result {
  const command = env.command("up");
  const check = env.command("status");
  const url = env.url();

  // Something answers already: started by an earlier up, or by someone else, which the answer says.
  if (env.run(check).exit === 0) {
    const ours = isRunning(env.dir, env.checkout);

    return done({
      up: true,
      started: false,
      ...url,
      note: ours ? "it was up already" : "env.status passed before lathe started anything: what answers may not be this task's",
    });
  }

  if (isRunning(env.dir, env.checkout))
    return act("what an earlier lth env up started still runs, and env.status fails", "take it down first: lth env down");

  const limit = env.timeoutMs();
  const until = Date.now() + limit;

  startGroup(env.dir, env.checkout, command, env.processEnv());

  const log = logOf(env.dir).path;

  for (;;) {
    // One that returned well may have left its services to another program (a container's), so the wait goes on.
    const exit = exitOf(env.dir);

    if (exit !== undefined && exit !== 0) {
      stopGroup(env.dir, env.checkout);

      return act(`env.up failed (exit ${exit})`, `read ${log}, fix it, then lth env up again`, {
        up: false,
        exit,
        output: tail(logOf(env.dir).text),
        log,
      });
    }

    const left = until - Date.now();

    if (left <= 0) break;

    if (env.run(check, left).exit === 0) return done({ up: true, started: true, ...url, log });

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, Math.min(POLL_MS, until - Date.now())));
  }

  stopGroup(env.dir, env.checkout);

  return act(
    `env.status did not pass in time (env.timeout, ${limit / 1000}s): what env.up started was stopped`,
    `read ${log}; if it only needs longer, lth config set env.timeout <seconds>`,
    { up: false, output: tail(logOf(env.dir).text), log },
  );
}

function status(env: Environment): Result {
  const known = { ...env.url(), ...env.testData() };
  const command = env.optional("status");

  // What is known is shown even where nothing can say whether it is up.
  if (command === undefined) return act(...missing("status"), known);

  const ran = env.run(command);
  const data = { up: ran.exit === 0, exit: ran.exit, output: ran.output, ...known };

  return data.up ? done(data) : act(`env.status ${why(ran)}: the environment is not up`, "bring it up: lth env up", data);
}

/** Runs `env.down` when it is set, then stops what `lth env up` started and still runs. */
function down(env: Environment): Result {
  const command = env.optional("down");

  if (command === undefined) return stopGroup(env.dir, env.checkout) ? done({ stopped: true }) : act(...missing("down"));

  const ran = env.run(command);
  const data = { exit: ran.exit, output: ran.output, stopped: stopGroup(env.dir, env.checkout) };

  return ran.exit === 0 ? done(data) : act(`env.down ${why(ran)}`, "read its output, fix it, then lth env down again", data);
}

function reset(env: Environment): Result {
  const url = env.url();
  const ran = env.run(env.command("reset"));
  const data = { exit: ran.exit, output: ran.output, ...url };

  return ran.exit === 0 ? done(data) : act(`env.reset ${why(ran)}`, "read its output, fix it, then lth env reset again", data);
}
