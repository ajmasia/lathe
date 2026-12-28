/**
 * The session-start hook (#221): when an agent session starts, resumes, is cleared or compacted in an open task's
 * checkout, the task's state, criteria, next step, open decisions and inbox go into its context, as `lth resume`
 * gives them. It fails open: it protects nothing, so on any error the session starts as before (unlike the read
 * hook, ADR 0003). It reads only lathe's local state and git, never the tracker.
 */
import { readFileSync } from "node:fs";
import { adapterFor } from "./agent/index.ts";
import { resumeTask } from "./work.ts";

/** At most this many bytes go into the session's context. */
export const CAP = 4096;

interface Resumed {
  task: { issue: string; title?: string; state: string; branch?: string };
  criteria: { text: string; met: boolean }[];
  next: string;
  files: { work: string };
  inbox?: { kind: string; text: string }[];
}

/** The work file's decisions not answered yet: its `[blocking]` and `[queue]` lines. */
function openDecisions(work: string): string[] {
  let text: string;

  try {
    text = readFileSync(work, "utf8");
  } catch {
    return [];
  }

  const at = text.search(/^## Decisions\s*$/m);

  if (at < 0) return [];

  const body = text.slice(at).split("\n").slice(1);
  const end = body.findIndex((l) => l.startsWith("## "));

  return (end < 0 ? body : body.slice(0, end)).filter((l) => /^\s*[-*]\s+\[(blocking|queue)\]/.test(l)).map((l) => l.trim());
}

/** Cuts `text` to `CAP` bytes on a line, keeping the closing pointer to `lth resume`. */
function capped(text: string, tail: string): string {
  const whole = `${text}\n\n${tail}`;

  if (Buffer.byteLength(whole) <= CAP) return whole;

  const room = CAP - Buffer.byteLength(`\n…(cut)\n\n${tail}`);
  let cut = Buffer.from(text)
    .subarray(0, room)
    .toString("utf8")
    .replace(/\uFFFD$/, "");

  cut = cut.slice(0, Math.max(cut.lastIndexOf("\n"), 0)) || cut;

  return `${cut}\n…(cut)\n\n${tail}`;
}

/**
 * What a session starting in `cwd` is told about its task, or undefined outside an open task. Reading the inbox
 * marks it read in the task's own session, as `lth resume` does there.
 */
export function sessionContext(cwd: string): string | undefined {
  let result;

  try {
    result = resumeTask(undefined, cwd);
  } catch {
    return undefined;
  }

  if (!result.ok) return undefined;

  const r = result.data as Resumed;

  if (r.task.state === "done") return undefined;

  const id = r.task.issue;
  const decisions = openDecisions(r.files.work);
  const lines = [
    `lathe: this session works on task #${id}${r.task.title ? ` (${r.task.title})` : ""}, in state ${r.task.state}.`,
    `Next: ${r.next.trim()}`,
    ...(r.criteria.length > 0 ? ["", "Criteria:", ...r.criteria.map((c) => `- [${c.met ? "x" : " "}] ${c.text}`)] : []),
    ...(decisions.length > 0 ? ["", "Open decisions:", ...decisions] : []),
    ...(r.inbox && r.inbox.length > 0
      ? ["", `Inbox, from the orchestrating session (${r.inbox.length}, now read):`, ...r.inbox.map((m) => `- ${m.kind}: ${m.text.trim()}`)]
      : []),
  ];

  return capped(lines.join("\n"), `For the detail: lth resume ${id}`);
}

/** `lth hook session-start`: the agent's session-start event in, the task's context out; never fails the session. */
export function runSessionStart(agent?: string): never {
  try {
    const adapter = adapterFor(agent);
    const cwd = adapter.sessionStartCwd(JSON.parse(readFileSync(0, "utf8")));
    const context = cwd ? sessionContext(cwd) : undefined;

    if (context) process.stdout.write(adapter.sessionStartAnswer(context));
  } catch {
    // Fail open: the session starts as before.
  }

  process.exit(0);
}
