/**
 * The Claude Code adapter's compaction window (#241, ADR 0032): `autoCompactWindow` in the user's settings, written
 * only when the user sets `compact.window`. lathe records what it wrote and what was there before, so it takes back
 * only its own value, and puts the user's back.
 */
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateHome } from "../paths.ts";

type Json = Record<string, unknown>;

interface Mark {
  wrote: number;
  /** The user's value before lathe's, or null when there was none. */
  before: number | null;
}

const KEY = "autoCompactWindow";
const markFile = () => join(stateHome(), "lth", "claude-compact-window.json");

/** What lathe wrote, per settings file: `CLAUDE_CONFIG_DIR` may point at another one. */
function readMarks(): Record<string, Mark> {
  try {
    const marks = JSON.parse(readFileSync(markFile(), "utf8")) as Record<string, Mark>;

    return marks && typeof marks === "object" && !Array.isArray(marks) ? marks : {};
  } catch {
    return {};
  }
}

/**
 * `settings` with the window `want`, or with lathe's own value taken back (and the user's put back) when `want` is
 * undefined; `save` records it once the settings are written. A value the user changed after lathe's is theirs.
 */
export function withWindow(file: string, settings: Json, want: number | undefined): { settings: Json; save: () => void } {
  const found = readMarks()[file];
  const mark = typeof found?.wrote === "number" ? found : undefined;
  const current = settings[KEY];
  const ours = mark !== undefined && current === mark.wrote;
  const next = { ...settings };

  if (want !== undefined) {
    const before = ours ? mark.before : typeof current === "number" ? current : null;

    next[KEY] = want;

    return { settings: next, save: () => writeMark(file, { wrote: want, before }) };
  }

  if (ours) {
    if (mark.before === null) delete next[KEY];
    else next[KEY] = mark.before;
  }

  return { settings: next, save: () => writeMark(file, undefined) };
}

/** Records `mark` for the settings `file`, or forgets it; the record goes once it holds none. */
function writeMark(file: string, mark: Mark | undefined): void {
  const marks = readMarks();

  if (mark) marks[file] = mark;
  else delete marks[file];

  if (Object.keys(marks).length === 0) return rmSync(markFile(), { force: true });

  mkdirSync(dirname(markFile()), { recursive: true, mode: 0o700 });
  writeFileSync(markFile(), JSON.stringify(marks) + "\n", { mode: 0o600 });
}

/** The context's size, from the last usage the transcript recorded; undefined when it cannot be read. */
export function contextTokens(transcript: string): number | undefined {
  let text: string;

  try {
    // The end of the file is enough: the last turns hold the last usage.
    const fd = openSync(transcript, "r");

    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, 1024 * 1024);
      const buffer = Buffer.alloc(length);

      readSync(fd, buffer, 0, length, size - length);
      text = buffer.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }

  for (const line of text.split("\n").reverse()) {
    let entry: Json;

    try {
      entry = JSON.parse(line) as Json;
    } catch {
      continue;
    }

    const usage = (entry.message as Json | undefined)?.usage as Record<string, unknown> | undefined;

    if (!usage) continue;

    const n = (k: string) => (typeof usage[k] === "number" ? (usage[k] as number) : 0);
    const total = n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens") + n("output_tokens");

    // An API error is recorded with every count at 0: it says nothing of the context.
    if (total > 0) return total;
  }

  return undefined;
}

/** Claude Code's PreCompact input, in lathe's words; throws on input it cannot read. */
export function compactEventOf(input: unknown): { cwd: string; auto: boolean; tokens?: number; session?: string } {
  const json = input as Json;

  if (typeof json?.cwd !== "string") throw new Error("no cwd in the compaction's input");

  const tokens = typeof json.transcript_path === "string" ? contextTokens(json.transcript_path) : undefined;

  return {
    cwd: json.cwd,
    auto: json.trigger === "auto",
    ...(tokens !== undefined ? { tokens } : {}),
    ...(typeof json.session_id === "string" ? { session: json.session_id } : {}),
  };
}
