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
  /** Where the agent writes the session down. */
  transcripts?: string[];
  /** Once the agent said the prompt waits: how long each transcript was then. */
  sizes?: number[];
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

/** An agent of the session asks for permission; its last call, when the same, gives the id the request does not carry. */
function recordAsk(dir: string, pid: number, { agent, call, transcripts }: CallEvent): void {
  const last = readCall(dir, nameOf(agent));
  const id = last?.pid === pid && call && last.digest === digestOf(call) ? last.id : undefined;

  writeCall(dir, nameOf(agent), { pid, ...(id ? { id } : {}), ...(call ? { call } : {}), asked: new Date().toISOString(), transcripts });
}

const sizeOf = (file: string) => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};

/** The agent says a prompt waits, not whose: every one asked and not said yet. With none, one no request came before. */
function recordWaits(dir: string, pid: number, { message }: CallEvent): void {
  const asked = names(dir).flatMap((name) => {
    const call = readCall(dir, name);

    return call?.asked && call.pid === pid ? [{ name, call }] : [];
  });

  if (asked.length === 0) writeCall(dir, MAIN, { pid, call: message ?? "", asked: new Date().toISOString(), sizes: [] });

  for (const { name, call } of asked.filter((a) => !a.call.sizes))
    writeCall(dir, name, { ...call, sizes: (call.transcripts ?? []).map(sizeOf) });
}

/** Whether `file` names `id` after its first `from` bytes. */
function namedSince(file: string, from: number, id: string): boolean {
  let fd: number | undefined;

  try {
    fd = openSync(file, "r");

    const added = Buffer.alloc(Math.max(fstatSync(fd).size - from, 0));

    readSync(fd, added, 0, added.length, from);

    return added.includes(`"${id}"`);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** No hook runs when a prompt is answered, but the agent then writes the call down again, by its id: started or declined. */
const answered = ({ id, transcripts = [], sizes = [] }: Call) =>
  id !== undefined && transcripts.some((file, i) => namedSince(file, sizes[i] ?? 0, id));

/** The permission prompts the task's window session waits at now. */
export function promptsOf(dir: string): Prompt[] {
  const waits = names(dir).flatMap((name) => {
    const call = readCall(dir, name);

    return call?.asked && call.sizes ? [{ name, call }] : [];
  });

  if (waits.length === 0) return [];

  const opened = windowSession(dir);

  return waits
    .filter(({ call }) => opened && isWindows(call.pid, opened) && !answered(call))
    .map(({ name, call }) => ({ name: `${name}:${call.asked}`, asks: call.call ?? "" }));
}

/** When the task's window session last made a call or started or ended a turn; 0 when it is not known. */
export const lastCallAt = (dir: string): number =>
  names(dir).reduce((last, name) => Math.max(last, statSync(fileOf(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0), 0);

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
