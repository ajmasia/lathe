/**
 * The Claude Code adapter's compaction window (#241, ADR 0032): `autoCompactWindow` in the user's settings, written
 * only when the user sets `compact.window`. lathe records what it wrote and what was there before, so it takes back
 * only its own value, and puts the user's back.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function readMark(): Mark | undefined {
  try {
    const mark = JSON.parse(readFileSync(markFile(), "utf8")) as Mark;

    return typeof mark.wrote === "number" ? mark : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `settings` with the window `want`, or with lathe's own value taken back (and the user's put back) when `want` is
 * undefined; `save` records it once the settings are written. A value the user changed after lathe's is theirs.
 */
export function withWindow(settings: Json, want: number | undefined): { settings: Json; save: () => void } {
  const mark = readMark();
  const current = settings[KEY];
  const ours = mark !== undefined && current === mark.wrote;
  const next = { ...settings };

  if (want !== undefined) {
    const before = ours ? mark.before : typeof current === "number" ? current : null;

    next[KEY] = want;

    return { settings: next, save: () => writeMark({ wrote: want, before }) };
  }

  if (ours) {
    if (mark.before === null) delete next[KEY];
    else next[KEY] = mark.before;
  }

  return { settings: next, save: () => rmSync(markFile(), { force: true }) };
}

function writeMark(mark: Mark): void {
  mkdirSync(dirname(markFile()), { recursive: true, mode: 0o700 });
  writeFileSync(markFile(), JSON.stringify(mark) + "\n", { mode: 0o600 });
}
