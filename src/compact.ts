/**
 * lathe's compaction settings (#156, ADR 0032). `compact.window`, the tokens the agent compacts at, is a user
 * setting: it goes into the agent's own user settings, one for every repo, and lathe writes nothing in a repo
 * (ADR 0002).
 */
import { getValue, readUserConfig } from "./config.ts";
import { LthError } from "./output.ts";

/** The smallest window lathe sets: below it a task's context would not fit. */
export const MIN_WINDOW = 100_000;

const tokens = (value: string) => (/^\d+$/.test(value) ? Number(value) : NaN);

/** Why `lth config [--user] set <key> <value>` cannot take this compaction setting, or undefined. */
export function compactSetProblem(user: boolean, key: string, value: string): string | undefined {
  // A value above or below it would turn the setting into what lathe cannot read: set the setting itself.
  if (key === "compact" || key.startsWith("compact.window.")) return `${key} would break compact.window: set compact.window itself`;

  if (key !== "compact.window") return undefined;

  if (!user)
    return "compact.window is a user setting: the agent's settings are one for every repo (lth config --user set compact.window <tokens>)";

  if (!(tokens(value) >= MIN_WINDOW))
    return `compact.window is a whole number of tokens, at least ${MIN_WINDOW}, not ${JSON.stringify(value)}`;

  return undefined;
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
