import { existsSync } from "node:fs";
import { currentTask } from "./deliver-push.ts";
import { exitOf, isRunning, logOf, startGroup } from "./env-group.ts";
import { ENV_COMMANDS } from "./env-local.ts";
import { Environment, missing, tail, takeDown, why, type Action } from "./env-settings.ts";
import { git } from "./git.ts";
import { config } from "./inspect.ts";
import { act, done, fail, LthError, type Result } from "./output.ts";
import { repoIdentity } from "./identity.ts";
import { appendEvent, writeState, type TaskState } from "./task.ts";
import { pickPort } from "./worktree.ts";

/** `lth env` (#227): a repo's app as it runs on this machine, brought up, checked, taken down and reset for a task. */

const isAction = (action: string | undefined): action is Action => action !== undefined && Object.hasOwn(ENV_COMMANDS, action);

/** How often `up` looks whether the environment answers. */
const POLL_MS = 500;

/** The task's checkout: its worktree when it has one, else this one while the task's branch is checked out here. */
export function checkoutOf(cwd: string, task: TaskState): string {
  const dir = task.worktree && existsSync(task.worktree) ? task.worktree : cwd;

  if (git(dir, "symbolic-ref", "--quiet", "--short", "HEAD").out !== task.branch)
    throw new LthError(`${task.branch} is not checked out here`, "switch to it, or run lth env from its worktree", 3);

  return git(dir, "rev-parse", "--show-toplevel").out;
}

/**
 * `lth env up|status|down|reset [<issue>]`: runs the repo's command in the task's checkout and reports its exit code
 * and the end of its output. The event log gets the action and how it ended, never a setting's value.
 */
export function envCommand(action: string | undefined, issue: string | undefined, cwd: string): Result {
  if (!isAction(action)) return fail("wrong arguments for env", "lth env up|status|down|reset [<issue>]");

  const found = currentTask(cwd, issue, true);
  const { dir } = found;
  const checkout = checkoutOf(cwd, found.task);
  // Only up gives one, as it starts the app, and only to an app its settings put on one (#288).
  const task = action === "up" && found.task.port === undefined && usesPort(checkout) ? withPort(cwd, dir, found.task) : found.task;
  const env = new Environment(dir, checkout, task);
  const result = { up, status, down, reset }[action](env);

  appendEvent(dir, { event: "env", action, ok: result.ok });

  return result;
}

/**
 * Whether `env.url` or one of the `env.*` commands puts the app on the task's port, with `{port}`. `PORT` alone does
 * not: a command may read it with a default (`${PORT:-3000}`) that a fixed `env.url` looks at.
 */
const usesPort = (checkout: string) =>
  ["env.url", ...Object.values(ENV_COMMANDS)].some((key) => {
    let value: unknown;

    try {
      value = config(checkout, key);
    } catch (e) {
      // A shared command not accepted yet stops only what runs it, and says so there.
      if (e instanceof LthError) return false;

      throw e;
    }

    return typeof value === "string" && value.includes("{port}");
  });

/** The task with the next free port after `worktree.port_base`, recorded; as it was when the repo sets none. */
function withPort(cwd: string, dir: string, task: TaskState): TaskState {
  const port = pickPort(repoIdentity(cwd).id);

  if (port === undefined) return task;

  const next = { ...task, port };

  writeState(dir, next);
  appendEvent(dir, { event: "port", port });

  return next;
}

function up(env: Environment): Result {
  const command = env.command("up");
  const check = env.command("status");
  const url = env.url();

  // Checked before anything starts: it runs if this fails.
  env.optional("down");

  // Something answers already: started by an earlier up, or by someone else, which the answer says.
  if (env.check(check).exit === 0) {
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

  let last: ReturnType<Environment["check"]> | undefined;

  for (;;) {
    // One that returned well may have left its services to another program (a container's), so the wait goes on.
    const exit = exitOf(env.dir);

    if (exit !== undefined && exit !== 0) {
      return gaveUp(env, `env.up failed (exit ${exit})`, `read ${log}, fix it, then lth env up again`, { exit });
    }

    const left = until - Date.now();

    if (left <= 0) break;

    last = env.check(check, left);

    if (last.exit === 0) return done({ up: true, started: true, ...url, log });

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, Math.min(POLL_MS, until - Date.now())));
  }

  return gaveUp(
    env,
    `env.status did not pass in time (env.timeout, ${limit / 1000}s)`,
    `read ${log}; if it only needs longer, lth config set env.timeout <seconds>`,
    last ? { status: { exit: last.exit, output: last.output } } : {},
  );
}

/** An `up` that did not work: what it started is taken down, and a failed `env.down` is said. */
function gaveUp(env: Environment, error: string, hint: string, data: object): Result {
  const { path, text } = logOf(env.dir);
  const { ran } = takeDown(env);
  const left = ran !== undefined && ran.exit !== 0;

  return act(
    left ? `${error}, and env.down ${why(ran)}: something may still run` : `${error}: what it started was taken down`,
    left ? `${hint}; take down what is left with lth env down` : hint,
    { up: false, ...data, output: tail(text), log: path, ...(left ? { down: { exit: ran.exit, output: ran.output } } : {}) },
  );
}

function status(env: Environment): Result {
  const known = { ...env.url(), ...env.testData() };
  const command = env.optional("status");

  // What is known is shown even where nothing can say whether it is up.
  if (command === undefined) return act(...missing("status"), known);

  const ran = env.check(command);
  const data = { up: ran.exit === 0, exit: ran.exit, output: ran.output, ...known };

  return data.up ? done(data) : act(`env.status ${why(ran)}: the environment is not up`, "bring it up: lth env up", data);
}

function down(env: Environment): Result {
  const { stopped, ran } = takeDown(env);

  if (ran === undefined) return stopped ? done({ stopped }) : act(...missing("down"));

  const data = { exit: ran.exit, output: ran.output, stopped };

  return ran.exit === 0 ? done(data) : act(`env.down ${why(ran)}`, "read its output, fix it, then lth env down again", data);
}

function reset(env: Environment): Result {
  const url = env.url();
  const ran = env.run(env.command("reset"));
  const data = { exit: ran.exit, output: ran.output, ...url };

  return ran.exit === 0 ? done(data) : act(`env.reset ${why(ran)}`, "read its output, fix it, then lth env reset again", data);
}
