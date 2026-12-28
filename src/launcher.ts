/**
 * The `lth` the user and their agents run (ADR 0030): a small script in `~/.local/bin` that runs the stable copy
 * `lth install` made. Only a file with the text lathe writes, running a copy in lathe's own runtime folder, is lathe's; any other is left and reported.
 */
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { binHome, runtimesDir } from "./paths.ts";
import { quoted } from "./publish.ts";

/** What became of the launcher, and whether `lth` now runs it. */
export interface LauncherReport {
  file: string;
  ok: boolean;
  changed: boolean;
  detail: string;
}

const launcherFile = () => join(binHome(), "lth");

const HEADER = "#!/bin/sh\n# Written by lth install: runs lathe's installed copy. lth uninstall removes it.\n";

const script = (bin: string) => `${HEADER}exec ${quoted(process.execPath)} ${quoted(bin)} "$@"\n`;

const WORD = "'((?:[^']|'\\\\'')*)'";
const EXEC = new RegExp(`^exec ${WORD} ${WORD} "\\$@"\\n$`);

const unquoted = (word: string) => word.replaceAll("'\\''", "'");

/** Whether `bin` is the entry point of a copy in lathe's runtime folder: a launcher that runs anything else was edited. */
function isCopy(bin: string): boolean {
  const commit = basename(dirname(dirname(bin)));

  return /^[0-9a-f]{40,64}$/.test(commit) && bin === join(runtimesDir(), commit, "bin", "lth.js");
}

/** The Node and the copy the launcher at `file` runs; undefined when it is not lathe's: a link, any other text, or another lathe. */
function launcherAt(file: string): { node: string; bin: string } | undefined {
  try {
    if (!lstatSync(file).isFile()) return undefined;

    const text = readFileSync(file, "utf8");
    const parts = text.startsWith(HEADER) ? EXEC.exec(text.slice(HEADER.length)) : null;

    if (!parts) return undefined;

    const bin = unquoted(parts[2]!);

    return isCopy(bin) ? { node: unquoted(parts[1]!), bin } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether anything is at `file`, a dangling link included. */
const taken = (file: string) => lstatSync(file, { throwIfNoEntry: false }) !== undefined;

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);

    return true;
  } catch {
    return false;
  }
}

/** The first `lth` the shell would run, as PATH names it. */
function onPath(): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const file = resolve(dir, "lth");

    try {
      accessSync(file, constants.X_OK);

      if (statSync(file).isFile()) return file;
    } catch {
      // Not here, or not one the shell would run.
    }
  }

  return undefined;
}

const sameFile = (a: string, b: string) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
};

/** Whether `lth` is on PATH, and which copy it runs. */
function status(): { ok: boolean; detail: string } {
  const file = launcherFile();
  const ours = launcherAt(file);
  const found = onPath();

  if (!ours && taken(file)) {
    const runs = found && !sameFile(found, file) ? `; lth on PATH is ${found}` : "";

    return { ok: false, detail: `${file} is not lathe's, so it is left as it is${runs}: move it away, then run lth install again` };
  }

  if (!ours) {
    const what = found ? `lth on PATH is ${found}, not the one lth install writes` : "lth is not on PATH";

    return { ok: false, detail: `${what}: run lth install to add ${file}` };
  }

  if (!existsSync(ours.node) || !existsSync(ours.bin))
    return { ok: false, detail: `${file} runs a Node or a copy of lathe that is gone: run lth install again from a lathe checkout` };

  if (!executable(file)) return { ok: false, detail: `${file} is not executable: run lth install again to repair it` };

  if (!found) {
    const add = `export PATH=${quoted(dirname(file))}:"$PATH"`;

    return { ok: false, detail: `lth is not on PATH: add this line to your shell's profile and open a new shell: ${add}` };
  }

  if (!sameFile(found, file)) return { ok: false, detail: `lth on PATH is ${found}, not lathe's: it comes before ${file}` };

  // The copy's folder is named by its commit.
  const copy = dirname(dirname(ours.bin));

  return { ok: true, detail: `${found} runs lathe at ${basename(copy).slice(0, 7)} (${copy})` };
}

/** For lth doctor. */
export const launcherNote = () => ({ name: "lth on PATH", ...status() });

/**
 * Writes the launcher that runs `bin`, or updates lathe's own. One that is not lathe's stays. A launcher that cannot
 * be written is reported, not thrown: the hook is already installed.
 */
export function installLauncher(bin: string): LauncherReport {
  const file = launcherFile();
  const text = script(bin);
  let changed = false;

  try {
    if (!taken(file)) {
      mkdirSync(dirname(file), { recursive: true });
      // Exclusive: an lth put there meanwhile is not written over, nor is a link followed.
      writeFileSync(file, text, { mode: 0o755, flag: "wx" });
      changed = true;
    } else if (launcherAt(file) && (readFileSync(file, "utf8") !== text || !executable(file))) {
      const tmp = `${file}.${process.pid}.tmp`;

      writeFileSync(tmp, text, { mode: 0o755, flag: "wx" });
      renameSync(tmp, file);
      changed = true;
    }
  } catch (e) {
    return { file, ok: false, changed, detail: `${file} could not be written: ${reason(e)}` };
  }

  return { file, changed, ...status() };
}

/** Removes the launcher when it is lathe's; any other lth there is left and said. */
export function uninstallLauncher(): LauncherReport {
  const file = launcherFile();

  if (!taken(file)) return { file, ok: true, changed: false, detail: "no launcher to remove" };

  if (!launcherAt(file)) return { file, ok: false, changed: false, detail: `${file} is not lathe's: left as it is` };

  try {
    rmSync(file);
  } catch (e) {
    return { file, ok: false, changed: false, detail: `${file} could not be removed: ${reason(e)}` };
  }

  return { file, ok: true, changed: true, detail: "removed" };
}
