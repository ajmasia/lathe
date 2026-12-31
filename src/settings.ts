/**
 * Where lathe's settings live, `~/.config/lathe` (ADR 0044), and the one copy of what the folder before it,
 * `~/.config/lth`, held. Every path to a setting comes from here, so nothing reads one before the copy is whole:
 * a scan never runs without the user's lists. The old folder is only ever read.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { LthError } from "./output.ts";
import { configHome } from "./paths.ts";

/** Why the settings cannot be used yet: the two folders disagree, or the copy failed. */
export class SettingsError extends LthError {}

/** What lathe keeps in the folder; anything else in the old one is not copied, nor read. */
const OWN = ["config.yaml", "repos", "scanner"];

/** What a write of lathe's own leaves beside a file while it runs. */
const PASSING = /\.lock$|\.\d+\.tmp$/;

/** Written once every setting is in the new folder: from then on the old one is never looked at for settings. */
const MARK = ".moved-from-lth";
/** Written by the command that tells the user of the copy. */
const SAID = ".moved-said";

const newDir = (env?: NodeJS.ProcessEnv) => join(configHome(env), "lathe");
const oldDir = (env?: NodeJS.ProcessEnv) => join(configHome(env), "lth");

/** Lathe's settings folder, with what the old one held copied into it first. */
export function settingsDir(env?: NodeJS.ProcessEnv): string {
  const to = newDir(env);

  if (!existsSync(join(to, MARK))) bringOver(oldDir(env), to);

  return to;
}

/** This machine's own settings, apart from any repo (the vault folder). */
export function userConfigFile(env?: NodeJS.ProcessEnv): string {
  return join(settingsDir(env), "config.yaml");
}

const repoFile = (id: string) => join("repos", ...id.split("/")) + ".yaml";

/** Where a repo's config lives: outside the repo, keyed by its id (ADR 0002). */
export function repoConfigFile(id: string, env?: NodeJS.ProcessEnv): string {
  return join(settingsDir(env), repoFile(id));
}

/** Where the user keeps their words and allowed strings: outside any repo. */
export const scannerDir = (env?: NodeJS.ProcessEnv): string => join(settingsDir(env), "scanner");

/** Whether lathe is set up in the repo, for a guard: while the copy cannot be made, a config in either folder counts. */
export function hasRepoConfig(id: string): boolean {
  try {
    return existsSync(repoConfigFile(id));
  } catch (e) {
    if (!(e instanceof SettingsError)) throw e;

    return [newDir(), oldDir()].some((dir) => existsSync(join(dir, repoFile(id))));
  }
}

/** Why the settings cannot be used, or undefined when they can. */
export function settingsProblem(): SettingsError | undefined {
  try {
    settingsDir();
  } catch (e) {
    if (e instanceof SettingsError) return e;
  }

  return undefined;
}

/** A file of the old folder, by its path in it; or a link out of it, by where it leads. */
interface Entry {
  path: string;
  link?: string;
}

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);

/** A path with its links resolved, or undefined when it leads nowhere. */
function real(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch (e) {
    if (["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return undefined;

    throw e;
  }
}

/** The settings under `path` in the old folder. A link out of it stays a link (a config kept with the user's dotfiles). */
function entriesAt(from: string, to: string, path: string): Entry[] {
  const at = join(from, path);
  const stat = lstatSync(at, { throwIfNoEntry: false });

  if (!stat) return [];

  if (stat.isSymbolicLink()) {
    const leads = real(at);
    const linked = { path, link: leads ?? resolve(real(dirname(at))!, readlinkSync(at)) };

    if (leads === undefined) return [linked];

    // A folder already in the new place is compared file by file.
    const both = statSync(at).isDirectory() && existsSync(join(to, path)) && real(join(to, path)) !== leads;

    if (!inside(leads, real(from)!) && !both) return [linked];
  }

  const followed = statSync(at);

  if (followed.isFile()) return [{ path }];

  if (!followed.isDirectory()) return [];

  return readdirSync(at)
    .filter((name) => !PASSING.test(name))
    .flatMap((name) => entriesAt(from, to, join(path, name)));
}

const entriesOf = (from: string, to: string) => OWN.flatMap((name) => entriesAt(from, to, name));

/** How a setting of the old folder stands in the new one. */
function standing(from: string, to: string, { path, link }: Entry): "missing" | "same" | "different" {
  const there = join(to, path);

  if (!lstatSync(there, { throwIfNoEntry: false })) return "missing";

  const leads = real(there);

  if (link !== undefined && leads === undefined) return readlinkSync(there) === link ? "same" : "different";

  if (leads === undefined) return "different";

  if (leads === real(join(from, path))) return "same";

  if (!statSync(there).isFile() || real(join(from, path)) === undefined) return "different";

  return readFileSync(there).equals(readFileSync(join(from, path))) ? "same" : "different";
}

/** Makes the folders of `path` in the new folder, each with the permissions it has in the old one. */
function makeFolders(from: string, to: string, path: string): void {
  if (existsSync(join(to, path))) return;

  if (path === ".") mkdirSync(dirname(to), { recursive: true });
  else makeFolders(from, to, dirname(path));

  const mode = (statSync(join(from, path)).mode & 0o777) | 0o700;

  try {
    mkdirSync(join(to, path), { mode });
    chmodSync(join(to, path), mode);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
}

/** Puts one setting in the new folder, whole or not at all, and never over one already there. */
function bring(from: string, to: string, { path, link }: Entry): void {
  const there = join(to, path);

  makeFolders(from, to, dirname(path));

  if (link !== undefined) {
    unlessThere(() => symlinkSync(link, there));

    return;
  }

  const tmp = `${there}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);

  try {
    try {
      writeFileSync(fd, readFileSync(join(from, path)));
      fchmodSync(fd, statSync(join(from, path)).mode & 0o777);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }

    unlessThere(() => linkSync(tmp, there));
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Runs `make`, which refuses to write over what another lth put there first. Whether it made it. */
function unlessThere(make: () => void): boolean {
  try {
    make();

    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;

    throw e;
  }
}

const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/**
 * Copies the old folder's settings into the new one, then marks it done. Needs no lock: each file appears whole and
 * never over another, a run that stopped is taken up by the next, and nobody changes a setting before the mark is
 * there, so a difference found once it is there is another lth's later change.
 */
function bringOver(from: string, to: string): void {
  try {
    if (!statSync(from, { throwIfNoEntry: false }) || real(from) === real(to)) return;

    const entries = entriesOf(from, to);

    if (entries.length === 0) return;

    const differ = () => entries.filter((e) => standing(from, to, e) === "different");
    const before = differ();

    if (before.length === 0) for (const e of entries) if (standing(from, to, e) === "missing") bring(from, to, e);

    const left = before.length > 0 ? before : differ();

    if (existsSync(join(to, MARK))) return;

    if (left.length > 0) throw conflict(from, to, left);

    const files = Object.fromEntries(entries.filter((e) => e.link === undefined).map((e) => [e.path, digest(join(from, e.path))]));
    const mark = JSON.stringify({ at: new Date().toISOString(), files }) + "\n";

    unlessThere(() => writeFileSync(join(to, MARK), mark, { mode: 0o600, flag: "wx" }));
  } catch (e) {
    if (e instanceof LthError) throw e;

    throw new SettingsError(
      `cannot copy lathe's settings from ${from} to ${to}: ${e instanceof Error ? e.message : String(e)}`,
      `nothing in ${from} was changed; check that it can be read and ${to} written, then run lth again`,
    );
  }
}

function conflict(from: string, to: string, entries: Entry[]): SettingsError {
  const names = entries.map((e) => e.path).join(", ");

  return new SettingsError(
    `lathe's settings are now in ${to}, and these are there and in ${from} with different content: ${names}`,
    `lathe changed neither; for each, leave what you want to keep in ${to}, move the one in ${from} out of that folder, then run lth again`,
    3,
  );
}

/** What the first command after the copy tells the user; undefined once told, or with nothing copied. */
export function movedNotice(): string | undefined {
  // `lth update` drops what the install it runs answers: the user's next command tells them.
  if (process.env.LTH_INSTALLER === "1") return undefined;

  try {
    const to = newDir();

    if (!existsSync(join(to, MARK)) || !unlessThere(() => writeFileSync(join(to, SAID), "", { mode: 0o600, flag: "wx" }))) return undefined;

    return `lathe's settings are now in ${to}, copied from ${oldDir()}, which was left as it is: lth doctor says when you can remove it`;
  } catch {
    // It could not be noted as told: the next command tries again.
    return undefined;
  }
}

export interface OldFolder {
  from: string;
  to: string;
  /** Whether the two names are one folder, by a link of the user's. */
  same: boolean;
  /** Settings the old folder holds that changed there after the copy. */
  changed: string[];
  /** Settings in the new folder that are links into the old one. */
  linked: string[];
  /** What else the old folder holds, which lathe never copied. */
  other: string[];
}

/** What is left of the old folder, once its settings are copied; undefined without one. */
export function oldFolder(): OldFolder | undefined {
  const to = settingsDir();
  const from = oldDir();

  if (!existsSync(from)) return undefined;

  if (real(from) === real(to)) return { from, to, same: true, changed: [], linked: [], other: [] };

  const entries = entriesOf(from, to);
  const copied = copiedFiles(to);
  const unchanged = (e: Entry) =>
    e.link !== undefined || (copied ? copied[e.path] === digest(join(from, e.path)) : standing(from, to, e) === "same");
  const places = [...new Set([...OWN, ...entries.map((e) => e.path)])];

  return {
    from,
    to,
    same: false,
    changed: entries.filter((e) => !unchanged(e)).map((e) => e.path),
    linked: places.filter((path) => inside(real(join(to, path)) ?? "", real(from)!)),
    other: readdirSync(from).filter((name) => !OWN.includes(name) && !PASSING.test(name)),
  };
}

/** Each file copied, with its digest then; undefined when the mark does not say. */
function copiedFiles(to: string): Record<string, string> | undefined {
  try {
    return (JSON.parse(readFileSync(join(to, MARK), "utf8")) as { files?: Record<string, string> }).files;
  } catch {
    return undefined;
  }
}
