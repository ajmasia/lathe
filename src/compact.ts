/**
 * lathe's compaction settings (#156, ADR 0032). `compact.window`, the tokens the agent compacts at, is a user
 * setting: it goes into the agent's own user settings, one for every repo, and lathe writes nothing in a repo
 * (ADR 0002).
 */
import { getValue, readRepoConfig, readUserConfig } from "./config.ts";
import { repoIdentity } from "./identity.ts";
import { LthError } from "./output.ts";

/** The smallest window lathe sets: below it a task's context would not fit. */
export const MIN_WINDOW = 100_000;

const tokens = (value: string) => (/^\d+$/.test(value) ? Number(value) : NaN);

/** Why `lth config [--user] set <key> <value>` cannot take this compaction setting, or undefined. */
export function compactSetProblem(user: boolean, key: string, value: string): string | undefined {
  // A value above or below a setting would turn it into what lathe cannot read: set the setting itself.
  if (key === "compact" || /^compact\.(window|mid_task|hold_max)\./.test(key))
    return `${key} would break lathe's compact settings: set compact.window, compact.mid_task or compact.hold_max itself`;

  if (key === "compact.mid_task" && !MODES.includes(value as Mode))
    return `compact.mid_task is ask, defer or auto, not ${JSON.stringify(value)}`;

  if (key === "compact.hold_max" && !(tokens(value) > windowOrMin()))
    return `compact.hold_max is a whole number of tokens above compact.window (${windowOrMin()}), and below the model's context limit, not ${JSON.stringify(value)}`;

  if (key === "compact.hold_max" && !(tokens(value) >= MIN_WINDOW))
    return `compact.hold_max is a whole number of tokens, at least ${MIN_WINDOW}, not ${JSON.stringify(value)}`;

  if (key !== "compact.window") return undefined;

  if (!user)
    return "compact.window is a user setting: the agent's settings are one for every repo (lth config --user set compact.window <tokens>)";

  if (!(tokens(value) >= MIN_WINDOW))
    return `compact.window is a whole number of tokens, at least ${MIN_WINDOW}, not ${JSON.stringify(value)}`;

  return undefined;
}

/** The window set, or the smallest one: a ceiling must be above it. */
function windowOrMin(): number {
  try {
    return compactWindow() ?? MIN_WINDOW;
  } catch {
    return MIN_WINDOW;
  }
}

/** The window the user set, or undefined; a value lathe cannot use is refused, never written. */
export function compactWindow(): number | undefined {
  const raw = getValue(readUserConfig(), "compact.window");

  if (raw === undefined || raw === null) return undefined;

  const value = typeof raw === "number" ? raw : tokens(String(raw));

  if (!Number.isInteger(value) || value < MIN_WINDOW)
    throw new LthError(
      `compact.window is ${JSON.stringify(raw)}, not a number of tokens of at least ${MIN_WINDOW}`,
      "lth config --user set compact.window <tokens>",
    );

  return value;
}

/** What an automatic compaction does while a task is building (#242). */
export type Mode = "ask" | "defer" | "auto";

const MODES: Mode[] = ["ask", "defer", "auto"];

/** A compaction setting: the repo's, else the user's. A repo config lathe cannot read throws: nothing is held. */
function setting(cwd: string, key: string): unknown {
  let id: string | undefined;

  try {
    id = repoIdentity(cwd).id;
  } catch {
    id = undefined;
  }

  return (id === undefined ? undefined : getValue(readRepoConfig(id), key)) ?? getValue(readUserConfig(), key);
}

/**
 * The hold's settings for a session in `cwd`: `compact.mid_task` (ask by default) and the ceiling, `compact.hold_max`.
 * Claude Code compacts when the context reaches the window, so the ceiling must be above `compact.window`, and below the
 * model's real limit, which only the user knows: a compaction held at that limit fails the request. Without both set,
 * or with the ceiling not above the window, nothing is held (`holdMax` 0). A value lathe cannot use throws: the hook
 * then lets the compaction go.
 */
export function holdPolicy(cwd: string): { mode: Mode; holdMax: number } {
  const mode = setting(cwd, "compact.mid_task") ?? "ask";

  if (!MODES.includes(mode as Mode))
    throw new LthError(`compact.mid_task is ${JSON.stringify(mode)}`, "lth config set compact.mid_task ask, defer or auto");

  const window = compactWindow();
  const raw = setting(cwd, "compact.hold_max");

  if (window === undefined || raw === undefined || raw === null) return { mode: mode as Mode, holdMax: 0 };

  const set = typeof raw === "number" ? raw : tokens(String(raw));

  if (!Number.isInteger(set) || set < MIN_WINDOW)
    throw new LthError(`compact.hold_max is ${JSON.stringify(raw)}`, "lth config set compact.hold_max <tokens>");

  return { mode: mode as Mode, holdMax: set > window ? set : 0 };
}

/**
 * Whether an automatic compaction is held: only while the session's task is building, with a mode that holds and a
 * context size known and below the ceiling. Anything else lets it go ahead.
 */
export function holds(c: { auto: boolean; building: boolean; mode: Mode; tokens: number | undefined; holdMax: number }): boolean {
  return c.auto && c.building && c.mode !== "auto" && c.tokens !== undefined && c.tokens < c.holdMax;
}
