/**
 * `read.allow` (ADR 0051): the credential files the user lets the agent read, kept in their own settings and changed only
 * with their yes in a terminal; and what the hook refuses so that the agent changes it no other way.
 */
import { closeSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { getValue, readUserConfig, setValue, updateUserConfig } from "./config.ts";
import { absolute, commandWords, credentialReason, expandBraces, type Where } from "./credentials.ts";
import type { Check } from "./doctor.ts";
import { globRegex } from "./guard.ts";
import { act, done, fail, LthError, type Result } from "./output.ts";
import { configHome, userHome } from "./paths.ts";

export const ALLOW_KEY = "read.allow";

/** Why `lth config` cannot set the key, or undefined; the list itself, in the user's settings, is `setAllowedReads`'s. */
export function readSetProblem(user: boolean, key: string): string | undefined {
  if (key !== "read" && !key.startsWith("read.")) return undefined;

  if (user && key === ALLOW_KEY) return undefined;

  return `${ALLOW_KEY} is the user's own setting only, and the only one under read: lth config --user set ${ALLOW_KEY} <paths>`;
}

const listed = (value: string) =>
  value
    .split(",")
    .map((path) => path.trim())
    .filter(Boolean);

/** Why a path cannot be in the list, or undefined. `path` has its `~` expanded. */
function pathProblem(path: string): string | undefined {
  const shown = JSON.stringify(path);

  if (/\p{C}/u.test(path)) return `${shown} holds characters that do not show`;

  if (/[*?[\]{}]/.test(path)) return `${shown} is a glob: give each file's exact path`;

  if (!isAbsolute(path)) return `${shown} is relative: give its path from / or ~/`;

  let stat;

  try {
    stat = lstatSync(path);
  } catch (e) {
    return `${shown} cannot be found (${(e as NodeJS.ErrnoException).code ?? String(e)})`;
  }

  if (stat.isSymbolicLink()) return `${shown} is a link: give the path of the file it leads to`;

  if (stat.isDirectory()) return `${shown} is a folder: give each file's exact path`;

  return stat.isFile() ? undefined : `${shown} is not a file`;
}

/** The paths a value lists, resolved; or why it cannot be used, all of it: one bad entry leaves nothing allowed. */
function parsed(value: string): { paths: string[]; problem?: string } {
  const paths = listed(value).map((path) => path.replace(/^~(?=\/|$)/, userHome()));
  const problem = paths.map(pathProblem).find((p) => p !== undefined);

  return problem === undefined ? { paths: [...new Set(paths.map((p) => resolve(p)))] } : { paths: [], problem };
}

/** The files the user allows; none, with the reason, when their settings or the list cannot be used. */
export function allowedReads(): { paths: string[]; problem?: string } {
  try {
    const doc = readUserConfig();
    const value = getValue(doc, ALLOW_KEY);

    if (value === undefined || value === null) {
      const above = getValue(doc, "read");

      return above === undefined || above === null || (typeof above === "object" && !Array.isArray(above))
        ? { paths: [] }
        : { paths: [], problem: "read holds a value of its own, not allow" };
    }

    if (typeof value !== "string") return { paths: [], problem: `${ALLOW_KEY} is not text: write the paths split by commas` };

    return parsed(value);
  } catch (e) {
    return { paths: [], problem: e instanceof LthError ? `${e.message}: ${e.hint}` : String(e) };
  }
}

const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** Shows `text` in the terminal lth was run from and waits for a line: whether it is a yes, or undefined with no terminal. */
export function askInTerminal(text: string): boolean | undefined {
  let fd: number;

  try {
    fd = openSync("/dev/tty", "r+");
  } catch {
    return undefined;
  }

  try {
    writeSync(fd, `${text}\nType yes to change it: `);

    const byte = Buffer.alloc(1);
    let line = "";

    while (line.length < 100 && readSync(fd, byte, 0, 1, null) === 1 && byte[0] !== 10) line += byte.toString("latin1");

    return line.trim().toLowerCase() === "yes";
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** The list as it is written now, for the user to see what goes, even when lathe cannot use it. */
function current(): string[] {
  const value = getValue(readUserConfig(), ALLOW_KEY);

  if (value === undefined || value === null) return [];

  return typeof value === "string" ? listed(value) : [JSON.stringify(value)];
}

/**
 * `lth config --user set read.allow <paths>`: replaces the list, once the user says yes to what is added and removed in a
 * terminal. The agent's commands have none, and there is no `--approve`: a hash lth prints is one the agent could give.
 */
export function setAllowedReads(value: string, ask: (text: string) => boolean | undefined = askInTerminal): Result {
  const next = parsed(value);

  if (next.problem !== undefined)
    return fail(next.problem, `lth config --user set ${ALLOW_KEY} takes the exact paths of files, split by commas; '' clears it`);

  const paths = next.paths;
  const where: Where = { home: userHome(), cwd: "/", env: process.env, allow: paths };
  const kept = paths.find((path) => credentialReason(path, where) !== undefined);

  if (kept !== undefined)
    return fail(
      `${JSON.stringify(kept)} goes through a linked folder, and what it leads to would still be denied`,
      `list its real path too: ${JSON.stringify(realpathSync(kept))}`,
    );

  const before = current();
  const text = [
    "lathe: the credential files the agent may read, in every session on this machine.",
    ...before.filter((p) => !paths.includes(p)).map((p) => `  - remove ${JSON.stringify(p)}`),
    ...paths.map((p) => `  ${before.includes(p) ? "  keep  " : "+ add   "} ${JSON.stringify(p)}`),
    ...(paths.length === 0 ? ["  none will be allowed"] : []),
  ].join("\n");
  const answer = ask(text);

  if (answer === undefined)
    return act(
      `${ALLOW_KEY} changes only with the user's yes in a terminal, and there is none here: nothing was changed`,
      `the user runs it in a terminal of their own, outside the agent: lth config --user set ${ALLOW_KEY} ${quoted(paths.join(", "))}`,
    );

  if (!answer) return act("the user did not say yes: nothing was changed", "run it again to change it");

  const file = updateUserConfig((doc) => setValue(doc, ALLOW_KEY, paths.join(", ")));

  return done({ key: ALLOW_KEY, value: paths.join(", "), file });
}

/** Where a path leads through every link in it, the last one too, whether or not what it leads to is there. */
function follower(): (path: string) => string {
  const folders = new Map<string, string>();

  const follow = (path: string, links: number): string => {
    const up = dirname(path);

    if (up === path) return path;

    let folder = folders.get(up);

    if (folder === undefined) folders.set(up, (folder = follow(up, links)));

    const at = join(folder, basename(path));

    try {
      if (links < 40 && lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink())
        return follow(resolve(folder, readlinkSync(at)), links + 1);
    } catch {
      // Not one that can be looked at: it stays as written.
    }

    return at;
  };

  return (path) => follow(path, 0);
}

/** The settings file that holds the list, and the one it would be copied from (ADR 0044): each as written and where it leads. */
function settingsFiles(follow: (path: string) => string): string[] {
  let base: string;

  try {
    base = configHome();
  } catch {
    // With no usable home lathe reads no settings, so there is no list to guard.
    return [];
  }

  return both(
    ["lathe", "lth"].map((dir) => join(base, dir, "config.yaml")),
    follow,
  );
}

/** Paths as written and where they lead, in lower case: a file system may not tell `Config.yaml` from `config.yaml`. */
const both = (paths: string[], follow: (path: string) => string) => [
  ...new Set([...paths, ...paths.map(follow)].map((p) => p.toLowerCase())),
];

/** Whether a path is the user's settings file, through links and in any letter case. */
export function isUserSettings(path: string, cwd: string): boolean {
  const follow = follower();
  const files = settingsFiles(follow);

  return both([resolve(cwd, path)], follow).some((p) => files.includes(p));
}

/** What moves, copies, links or removes a folder whole. */
const MOVERS = /^(mv|cp|ln|rm|rsync|install|ditto|tar|unzip|move-item|copy-item|remove-item|new-item)$/i;

/** `${NAME:-default}` and its like as the shell would read them: the variable when it is set, else the default. */
function withDefaults(command: string, env: NodeJS.ProcessEnv): string {
  let text = command;

  for (let i = 0; i < 10; i++) {
    const next = text.replace(/\$\{(\w+):?[-=]([^{}]*)\}/g, (_, name: string, other: string) => env[name] || other);

    if (next === text) break;

    text = next;
  }

  return text;
}

/**
 * Whether a shell command sets the list, or could change the settings file: it names it, whole, by a glob or from a folder a
 * `cd` leads to; it names a `config.yaml` beside the file's folder (`cp config.yaml <folder>`); or it moves, copies, links
 * or removes that folder, or puts one of its name in the folder above. Plain text, as the read hook reads commands.
 */
function commandChanges(command: string, where: Where): boolean {
  const plain = withDefaults(command.replaceAll("\\\n", " ").replace(/["']/g, ""), where.env ?? {});

  if (/\bconfig\s+--user\s+set\s+read\.allow\b/.test(plain)) return true;

  const follow = follower();
  const files = settingsFiles(follow);
  const folders = both(
    files.map((f) => dirname(f)),
    follow,
  );
  const above = folders.map((f) => dirname(f));
  const words = commandWords(plain);
  const dirs = new Set([where.cwd]);
  const moves = words.some((word) => MOVERS.test(basename(word)));
  let folder = false;
  let parent = false;
  let named = false;
  let namesake = false;

  for (let i = 0; i < words.length - 1; i++) {
    if (!/^(cd|pushd|chdir|Set-Location|sl)$/i.test(words[i]!)) continue;

    for (const cwd of [...dirs]) if (dirs.size < 64) dirs.add(absolute(words[i + 1]!, { ...where, cwd }));
  }

  const names = new Set(
    words.flatMap((word) => {
      const value = word.slice(word.indexOf("=") + 1);

      return [word, value, ...value.split(/[@:,]/)].flatMap(expandBraces);
    }),
  );

  names.delete("");

  for (const name of names) {
    const last = basename(name).toLowerCase();

    if (last === "config.yaml") named = true;

    if (last === "lathe" || last === "lth") namesake = true;

    for (const full of new Set([...dirs].map((cwd) => absolute(name, { ...where, cwd })))) {
      const paths = both([full], follow);

      if (paths.some((p) => files.includes(p))) return true;

      if (paths.some((p) => folders.includes(p))) folder = true;

      if (paths.some((p) => above.includes(p))) parent = true;

      if (!/[*?[]/.test(full)) continue;

      // A shell's `**` is a `*` unless asked for more.
      const glob = full.replace(/\*+/g, "*");

      if (files.some((f) => matches(glob, f))) return true;

      if (/\w/.test(last) && folders.some((f) => matches(glob, f))) folder = true;
    }
  }

  return (folder && (named || moves)) || (parent && namesake && moves);
}

function matches(glob: string, file: string): boolean {
  try {
    return globRegex(glob.toLowerCase()).test(file);
  } catch {
    // Not a glob a shell would read, such as a class with its range reversed.
    return false;
  }
}

/** Why a tool call would change what the agent may read, or undefined. */
export function allowGuard(call: { command?: string; writes?: string[] }, where: Where): string | undefined {
  if (!call.writes?.some((path) => isUserSettings(path, where.cwd)) && !(call.command && commandChanges(call.command, where)))
    return undefined;

  return (
    `This would change, or names in a command, the user's own lathe settings, which say what credentials the agent may read (${ALLOW_KEY}). ` +
    `Recover: read a setting with lth config --user get <key> and set any other with lth config --user set <key> <value>; ${ALLOW_KEY} is the user's to set, in a terminal of their own.`
  );
}

/** What the user can do about a denied read, with the command that adds a file to those already allowed. */
export function allowHint({ paths, problem }: { paths: string[]; problem?: string }): string {
  const command = `lth config --user set ${ALLOW_KEY} ${quoted([...paths, "<its exact path>"].join(", "))}`;
  const unused = problem === undefined ? "" : ` The list there now is not used: ${problem}.`;

  return ` To let the agent read that one file, the user can allow it, in a terminal of their own (the agent cannot): ${command}.${unused}`;
}

/** What doctor says of the list: its paths, never what they hold. */
export function allowNote(): Check {
  const name = "allowed reads";
  const { paths, problem } = allowedReads();

  if (problem !== undefined) return { name, ok: false, detail: `${ALLOW_KEY} is not used, so no credential file is allowed: ${problem}` };

  return {
    name,
    ok: true,
    detail: paths.length === 0 ? "none: the agent reads no credential file" : `the agent may read, by ${ALLOW_KEY}: ${paths.join(", ")}`,
  };
}
