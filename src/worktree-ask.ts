/**
 * A window session that stops at a permission prompt cannot run `lth` to say it waits, so the agent's hooks say it
 * (ADR 0045). The last call of the session's main thread and of each of its subagents is kept in the task's folder,
 * outside the repo. Nothing here answers a prompt: every hook says nothing and fails open.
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

/** The last call of one agent of the session, and the prompt it stopped at, if any. */
interface Call {
  pid: number;
  id?: string;
  /** The digest of what the call does: its text, which may hold a secret, is kept only for one that asks. */
  digest?: string;
  call?: string;
  /** When the agent asked for permission. */
  asked?: string;
  /** Where that agent writes its calls down, how much of it there was then, and how many of those lines named this one. */
  transcript?: string;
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

const MAIN = "main";
const nameOf = (agent: string | undefined) => (agent === undefined ? MAIN : `agent-${agent.replace(/[^\w-]/g, "_")}`);
const fileOf = (dir: string, name: string) => join(callsDir(dir), `${name}.json`);

const digestOf = (call: string) => createHash("sha256").update(call, "utf8").digest("hex");

function readCall(dir: string, name: string): Call | undefined {
  try {
    return JSON.parse(readFileSync(fileOf(dir, name), "utf8")) as Call;
  } catch {
    return undefined;
  }
}

/** Written whole: `lth status --wait` reads it at any moment. */
function writeCall(dir: string, name: string, call: Call): void {
  const tmp = `${fileOf(dir, name)}.${process.pid}.tmp`;

  mkdirSync(callsDir(dir), { recursive: true, mode: 0o700 });
  writeFileSync(tmp, JSON.stringify(call) + "\n", { mode: 0o600 });
  renameSync(tmp, fileOf(dir, name));
}

function names(dir: string): string[] {
  try {
    return readdirSync(callsDir(dir)).flatMap((f) => (f.endsWith(".json") ? [f.slice(0, -".json".length)] : []));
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

/** An agent of the session makes a call, or its main thread starts or ends a turn: it is at no prompt. */
export function recordCall(dir: string, pid: number, { agent, id, call }: Partial<CallEvent>): void {
  writeCall(dir, nameOf(agent), { pid, ...(id ? { id } : {}), ...(call ? { digest: digestOf(call) } : {}) });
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

/** An agent of the session asks for permission; its last call, when the same, gives the id the request does not carry. */
function recordAsk(dir: string, pid: number, { agent, call, transcript }: CallEvent): void {
  const last = readCall(dir, nameOf(agent));
  const id = last?.pid === pid && call && last.digest === digestOf(call) ? last.id : undefined;
  const before = id && transcript ? linesNaming(transcript, id) : undefined;

  writeCall(dir, nameOf(agent), {
    pid,
    ...(call ? { call } : {}),
    ...(transcript ? { transcript } : {}),
    ...(before ? { id, named: before.named, from: before.end } : {}),
    asked: new Date().toISOString(),
  });
}

/** When a file was last written; 0 for one that is not there. */
const writtenAt = (file: string | undefined) => (file ? (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) : 0);

/** How long the agent may take to write down the call it asks for: less than it takes to say that the prompt waits. */
const WRITES_MS = 5000;

/**
 * No hook runs when a prompt is answered, but the agent then writes the call down a second time, started or declined.
 * With no id to look for, whatever that agent writes later says it went on: it writes nothing while its prompt waits.
 */
function answered({ id, transcript, from, named = 0, asked }: Call): boolean {
  if (!transcript || !asked) return false;

  return id ? named + linesNaming(transcript, id, from).named > 1 : writtenAt(transcript) > Date.parse(asked) + WRITES_MS;
}

/** The agent says a prompt waits, not whose: every one asked and not answered. With none, one no request came before. */
function recordWaits(dir: string, pid: number, { message, transcript }: CallEvent): void {
  const open = names(dir).flatMap((name) => {
    const call = readCall(dir, name);

    return call?.asked && call.pid === pid && !answered(call) ? [{ name, call }] : [];
  });

  if (open.length === 0)
    writeCall(dir, MAIN, {
      pid,
      call: message ?? "",
      asked: new Date().toISOString(),
      ...(transcript ? { transcript } : {}),
      shown: true,
    });

  for (const { name, call } of open.filter((o) => !o.call.shown)) writeCall(dir, name, { ...call, shown: true });
}

/** The permission prompts the task's window session waits at now. */
export function promptsOf(dir: string): Prompt[] {
  const waits = names(dir).flatMap((name) => {
    const call = readCall(dir, name);

    return call?.shown ? [{ name, call }] : [];
  });

  if (waits.length === 0) return [];

  const opened = windowSession(dir);

  return waits
    .filter(({ call }) => opened && isWindows(call.pid, opened) && !answered(call))
    .map(({ name, call }) => ({ name: `${name}:${call.asked}`, asks: call.call ?? "" }));
}

/** When the task's window session last did something: a call, a turn's start or end, or what it wrote after it asked; 0 when not known. */
export const lastCallAt = (dir: string): number =>
  Math.max(0, ...names(dir).flatMap((name) => [writtenAt(fileOf(dir, name)), writtenAt(readCall(dir, name)?.transcript)]));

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
