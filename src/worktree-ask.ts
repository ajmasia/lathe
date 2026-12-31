/**
 * A window session that stops at a permission prompt cannot run `lth` to say it waits, so the agent's hooks say it
 * (ADR 0048). The last call of the session's main thread and of each of its subagents is kept in the task's folder,
 * outside the repo, and what one asks permission for in a file of its own, only until it is answered. Nothing here
 * answers a prompt: every hook says nothing and fails open.
 */
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { CallEvent } from "./agent/adapter.ts";
import { adapterFor } from "./agent/index.ts";
import { repoIdentity } from "./identity.ts";
import { taskSessionOf } from "./sessions.ts";
import { taskDir } from "./task.ts";
import { isWindows, windowSession } from "./worktree-window.ts";

/** The last call of one agent of the session. */
interface Call {
  id?: string;
  /** The digest of what the call does: its text, which may hold a secret, is kept only while it asks. */
  digest?: string;
  /** Where that agent writes its calls down. */
  transcript?: string;
}

/** A call that asks for permission. */
interface Ask {
  pid: number;
  id?: string;
  call: string;
  asked: string;
  transcript?: string;
  /** With an id: how much of the transcript there was when it asked, and how many of those lines named it. */
  from?: number;
  named?: number;
  /** Whether the agent said the prompt waits. */
  shown?: boolean;
}

/** A prompt the task's session waits at: which one, and what it asks. */
export interface Prompt {
  name: string;
  asks: string;
}

export const callsDir = (dir: string) => join(dir, "calls");

const CALL = ".json";
const ASK = ".ask";
const nameOf = (agent: string | undefined) => (agent === undefined ? "main" : `agent-${agent.replace(/[^\w-]/g, "_")}`);
const digestOf = (call: string) => createHash("sha256").update(call, "utf8").digest("hex");

function readAs<T>(dir: string, file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(join(callsDir(dir), file), "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** Written whole: `lth status --wait` reads it at any moment. */
function write(dir: string, file: string, value: Call | Ask): void {
  const path = join(callsDir(dir), file);
  const tmp = `${path}.${process.pid}.tmp`;

  mkdirSync(callsDir(dir), { recursive: true, mode: 0o700 });
  writeFileSync(tmp, JSON.stringify(value) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

function filesOf(dir: string, kind: typeof CALL | typeof ASK): string[] {
  try {
    return readdirSync(callsDir(dir)).filter((f) => f.endsWith(kind));
  } catch {
    return [];
  }
}

/** The folder of the task whose worktree holds `cwd`, when `pid` is its window's own agent. */
export function windowTask(cwd: string, pid: number): string | undefined {
  const issue = taskSessionOf(cwd);

  if (issue === undefined) return undefined;

  const dir = taskDir(repoIdentity(cwd).id, issue);
  const opened = windowSession(dir);

  return opened && isWindows(pid, opened) ? dir : undefined;
}

/** The whole lines `file` has from byte `from`: how many name `id`, and where they end. */
function linesNaming(file: string, id: string, from = 0): { named: number; end: number } {
  let fd: number | undefined;

  try {
    fd = openSync(file, "r");

    const added = Buffer.alloc(Math.max(fstatSync(fd).size - from, 0));

    readSync(fd, added, 0, added.length, from);

    const whole = added.subarray(0, added.lastIndexOf("\n") + 1);
    const named = whole
      .toString("utf8")
      .split("\n")
      .filter((l) => l.includes(`"${id}"`)).length;

    return { named, end: from + whole.length };
  } catch {
    return { named: 0, end: from };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** When a file was last written; 0 for one that is not there. */
const writtenAt = (file: string | undefined) => (file ? (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) : 0);

/** How long the agent may take to write down the call it asks for: less than it takes to say that the prompt waits. */
const WRITES_MS = 5000;

/**
 * No hook runs when a prompt is answered, but the agent then writes the call down a second time, started or declined.
 * With no id to look for, whatever that agent writes later says it went on: it writes nothing while its prompt waits.
 */
function answered({ id, transcript, from, named = 0, asked }: Ask): boolean {
  if (!transcript) return false;

  return id ? named + linesNaming(transcript, id, from).named > 1 : writtenAt(transcript) > Date.parse(asked) + WRITES_MS;
}

/**
 * The calls that ask and are not answered, in the session whose pids are `ours`. The others are deleted here, with what
 * they asked: each has a file name of its own, so one that asks meanwhile is never taken for one that was answered.
 */
function openAsks(dir: string, ours: (pid: number) => boolean): { file: string; ask: Ask }[] {
  return filesOf(dir, ASK).flatMap((file) => {
    const ask = readAs<Ask>(dir, file);

    if (ask && ours(ask.pid) && !answered(ask)) return [{ file, ask }];

    rmSync(join(callsDir(dir), file), { force: true });

    return [];
  });
}

/** Whatever this agent asked for is answered: it does something else now. */
function dropAsks(dir: string, name: string): void {
  for (const file of filesOf(dir, ASK)) if (file.startsWith(`${name}.`)) rmSync(join(callsDir(dir), file), { force: true });
}

function writeAsk(dir: string, name: string, ask: Omit<Ask, "asked">): void {
  dropAsks(dir, name);
  write(dir, `${name}.${Date.now()}-${process.pid}${ASK}`, { ...ask, asked: new Date().toISOString() });
}

/** An agent of the session makes a call, or its main thread starts or ends a turn: it is at no prompt. */
export function recordCall(dir: string, pid: number, { agent, id, call, transcript }: CallEvent): void {
  const name = nameOf(agent);

  write(dir, `${name}${CALL}`, {
    ...(id ? { id } : {}),
    ...(call ? { digest: digestOf(call) } : {}),
    ...(transcript ? { transcript } : {}),
  });
  dropAsks(dir, name);
  // What its other agents asked goes too, once answered.
  openAsks(dir, (p) => p === pid);
}

/** An agent of the session asks for permission; its last call, when the same, gives the id the request does not carry. */
function recordAsk(dir: string, pid: number, { agent, call = "", transcript }: CallEvent): void {
  const last = readAs<Call>(dir, `${nameOf(agent)}${CALL}`);
  const id = last?.digest === digestOf(call) ? last.id : undefined;
  const before = id && transcript ? linesNaming(transcript, id) : undefined;

  writeAsk(dir, nameOf(agent), {
    pid,
    call,
    ...(transcript ? { transcript } : {}),
    ...(before ? { id, named: before.named, from: before.end } : {}),
  });
}

/** The agent says a prompt waits, not whose: every one asked and not answered. With none, one no request came before. */
function recordWaits(dir: string, pid: number, { message = "", transcript }: CallEvent): void {
  const open = openAsks(dir, (p) => p === pid);

  if (open.length === 0) writeAsk(dir, nameOf(undefined), { pid, call: message, ...(transcript ? { transcript } : {}), shown: true });

  for (const { file, ask } of open) if (!ask.shown) write(dir, file, { ...ask, shown: true });
}

/** The permission prompts the task's window session waits at now. */
export function promptsOf(dir: string): Prompt[] {
  if (filesOf(dir, ASK).length === 0) return [];

  const opened = windowSession(dir);

  return openAsks(dir, (pid) => opened !== undefined && isWindows(pid, opened)).flatMap(({ file, ask }) =>
    ask.shown ? [{ name: file, asks: ask.call }] : [],
  );
}

/** When the task's window session last did something: a call, a turn's start or end, or what it wrote since; 0 when not known. */
export const lastCallAt = (dir: string): number =>
  Math.max(
    0,
    ...filesOf(dir, ASK).map((file) => writtenAt(join(callsDir(dir), file))),
    ...filesOf(dir, CALL).flatMap((file) => [writtenAt(join(callsDir(dir), file)), writtenAt(readAs<Call>(dir, file)?.transcript)]),
  );

/** `lth hook permission-request` and `lth hook notification`: records the prompt; never answers it, and says nothing. */
export function runAsk(kind: "permission-request" | "notification", agent?: string): never {
  try {
    const adapter = adapterFor(agent);
    const event = adapter.callEvent(JSON.parse(readFileSync(0, "utf8")));
    const pid = Number(adapter.agentSession());
    const dir = event.cwd && pid > 0 ? windowTask(event.cwd, pid) : undefined;

    if (dir) (kind === "notification" ? recordWaits : recordAsk)(dir, pid, event);
  } catch {
    // Fail open: the prompt goes to the user as usual.
  }

  process.exit(0);
}
