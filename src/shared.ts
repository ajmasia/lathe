/**
 * The settings a team shares, `lathe.yaml` beside the project's wiki (ADR 0043, 0049), and `setting`, the one way to read a
 * repo's setting: the user's own value, else the shared one. In the repo the file is read from the base branch, never from
 * the checkout, so a branch changes neither its own risk nor what lathe runs for it. A command from it runs only once the
 * user accepted it on this machine.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Document } from "yaml";
import { getValue, parseConfig, readRepoConfig, readUserConfig, setValue } from "./config.ts";
import { git, gitRaw } from "./git.ts";
import { branchName, hasRef, isBranch, originHead, usualName } from "./gitbase.ts";
import { repoIdentity } from "./identity.ts";
import { visible } from "./others.ts";
import { LthError } from "./output.ts";
import { repoStateDir } from "./paths.ts";

/** Where a wiki kept in its repo lives (ADR 0043). */
export const REPO_WIKI = "docs/wiki";

export const SHARED_FILE = "lathe.yaml";

const REPO_FILE = `${REPO_WIKI}/${SHARED_FILE}`;

/** A folder as the user gives it: `~/…` is their home, never a folder named `~`. */
export const expand = (value: string) => (/^~(\/|$)/.test(value) ? join(homedir(), value.slice(1)) : value);

/** What a team may share, one by one: any other key in the file is the user's or this machine's, and has no effect there. */
const SHARED = [
  /^(tracker|forge|forge\.required_checks|language|risk\.tier2|ui\.paths|worktree\.setup)$/,
  /^git\.(base|branch|pr_title|subject_max|body_max_lines)$/,
  /^commands\.[^.]+$/,
  /^env\.(url|up|status|down|reset|timeout|test_data)$/,
  /^pr\.(draft|reviewers)$/,
  /^clickup\.(workspace|list|statuses\.[^.]+)$/,
];

export const isShared = (key: string) => SHARED.some((k) => k.test(key));

/** Whether a shared value makes lathe run something: a command, or a program of this machine as an adapter. */
export const runs = (key: string, value: unknown) =>
  /^(commands\.[^.]+|worktree\.setup|env\.(up|status|down|reset))$/.test(key) ||
  (/^(tracker|forge)$/.test(key) && String(value).startsWith("tool:"));

export interface Place {
  /** The file, as the user finds it. */
  file: string;
  /** The branch it is read from, when it is the repo's own. */
  base?: string;
}

/** A shared file as read: its settings, or why it is another repo's. */
interface Shared extends Place {
  doc: Document;
  foreign?: string;
}

/** Whether the user set a key a team may share: one that only holds others (`forge.required_checks` under `forge`) says nothing of its own. */
export const isSet = (own: unknown): boolean => own !== undefined && own !== null && (typeof own !== "object" || Array.isArray(own));

const given = (value: unknown): value is string => typeof value === "string" && value !== "";

/** The branch the repo's shared settings are read from: the user's own base, else what git has as the default one, never the file's. */
export function readBase(cwd: string): string | undefined {
  const own = getValue(readRepoConfig(repoIdentity(cwd).id), "git.base");

  return given(own) ? branchName(cwd, own) : (originHead(cwd) ?? usualName(cwd));
}

/**
 * Where the repo's shared settings are, by what the user set and never by the file: beside a wiki outside the repo; or in
 * the repo, also with no place chosen, so that a fresh clone finds them; nowhere for a user who wants no wiki.
 */
export function sharedPlace(cwd: string): Place | undefined {
  const own = readRepoConfig(repoIdentity(cwd).id);
  const place = getValue(own, "vault.place");

  if (place === "none") return undefined;

  if (given(place) && place !== "repo") return { file: join(expand(place), SHARED_FILE) };

  const vault = getValue(readUserConfig(), "vault");
  const project = getValue(own, "vault.project");

  if (!given(place) && given(vault) && given(project)) return { file: join(expand(vault), project, SHARED_FILE) };

  const base = readBase(cwd);

  return base === undefined ? undefined : { file: REPO_FILE, base };
}

/** The file's text where it lives: on the base as origin has it, or as this clone does when origin has none. */
function textOf(cwd: string, { file, base }: Place): string | undefined {
  if (base === undefined) {
    if (!existsSync(file)) return undefined;

    try {
      return readFileSync(file, "utf8");
    } catch (e) {
      throw new LthError(`cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`, "fix the file, then run lth again");
    }
  }

  const remote = gitRaw(cwd, "cat-file", "blob", `refs/remotes/origin/${base}:${file}`);

  if (remote.ok) return remote.out;

  if (hasRef(cwd, `refs/remotes/origin/${base}`)) return undefined;

  const local = gitRaw(cwd, "cat-file", "blob", `refs/heads/${base}:${file}`);

  return local.ok ? local.out : undefined;
}

/** What the shared file is called to the user: with its branch, when it is the repo's. */
export const named = ({ file, base }: Place) => (base === undefined ? file : `${file} on ${base}`);

function readShared(cwd: string): Shared | undefined {
  const place = sharedPlace(cwd);
  const text = place && textOf(cwd, place);

  if (place === undefined || text === undefined) return undefined;

  const doc = parseConfig(text, named(place), "fix the shared settings, then run lth again");
  const { id } = repoIdentity(cwd);
  const repo = getValue(doc, "repo");

  // Outside the repo only the name says whose settings these are; in the repo they are its own, a fork's clone included.
  if (place.base === undefined && repo !== id) return { ...place, doc, foreign: given(repo) ? repo : "no repo" };

  return { ...place, doc };
}

/** Whether the repo in `cwd` has shared settings, for a guard: one that cannot be read still says lathe is used here. */
export function hasShared(cwd: string): boolean {
  const place = sharedPlace(cwd);

  return place !== undefined && textOf(cwd, place) !== undefined;
}

/** Whether a wiki is taken to be in the repo with no place set: its base has shared settings there. */
export const impliedInRepo = (cwd: string): boolean => sharedPlace(cwd)?.base !== undefined && hasShared(cwd);

const acceptedFile = (cwd: string) => join(repoStateDir(repoIdentity(cwd).id), "accepted-commands.json");

/** The shared commands the user accepted on this machine, by key, each with the text they saw. */
function accepted(cwd: string): Record<string, string> {
  const file = acceptedFile(cwd);

  if (!existsSync(file)) return {};

  try {
    const saved: unknown = JSON.parse(readFileSync(file, "utf8"));

    return saved !== null && typeof saved === "object" ? (saved as Record<string, string>) : {};
  } catch {
    // What cannot be read accepted nothing: the user is asked again.
    return {};
  }
}

const isAccepted = (saved: Record<string, string>, key: string, value: unknown) => Object.hasOwn(saved, key) && saved[key] === value;

/** Whether lathe refuses a shared value it would have to trust before it can check it: a base no branch is called, a branch pattern a shell reads. */
export const isUnsafe = (cwd: string, key: string, value: unknown): boolean =>
  value !== "" &&
  ((key === "git.base" && !isBranch(cwd, String(value))) ||
    (key === "git.branch" && !/^[\p{L}\p{N}_./@+#=,%{}-]+$/u.test(String(value))) ||
    (runs(key, value) && (typeof value !== "string" || visible(value) !== value)));

function refuseUnsafe(cwd: string, shared: Shared, key: string, value: unknown): void {
  if (isUnsafe(cwd, key, value))
    throw new LthError(
      `${key} in ${named(shared)} is ${JSON.stringify(value)}, which lathe does not use`,
      `fix it there, or set your own: lth config set ${key} <value>`,
      3,
    );
}

/** The shared value of a key as the file has it, checked but not accepted yet; undefined where nothing is shared. */
function sharedValue(cwd: string, key: string): { value: unknown; shared: Shared } | undefined {
  const shared = readShared(cwd);

  if (shared === undefined || shared.foreign !== undefined) return undefined;

  const value = getValue(shared.doc, key);

  if (value === undefined || value === null || value === "") return undefined;

  refuseUnsafe(cwd, shared, key, value);

  return { value, shared };
}

/**
 * A repo's setting: the user's own value, an empty one included, else the one its team shares. A shared command not accepted
 * yet stops what asked for it.
 */
export function setting(cwd: string, key: string): unknown {
  const own = getValue(readRepoConfig(repoIdentity(cwd).id), key);

  if (isSet(own) || !isShared(key)) return own;

  const found = sharedValue(cwd, key);

  if (found === undefined) return own;

  if (runs(key, found.value) && !isAccepted(accepted(cwd), key, found.value))
    throw new LthError(
      `${key} comes from ${named(found.shared)} and was not accepted on this machine: ${JSON.stringify(found.value)} is not run`,
      "from the main checkout, lth config accept shows the shared commands: accept them only on the user's OK",
      3,
      { key, value: found.value },
    );

  return found.value;
}

/** What the team shares of a key, for `lth config get`: where, whether it adds to the user's, and whether it still waits for them. */
export function sharedOf(cwd: string, key: string): { value: unknown; file: string; adds: boolean; pending: boolean } | undefined {
  if (!isShared(key)) return undefined;

  const found = sharedValue(cwd, key);

  return (
    found && {
      value: found.value,
      file: named(found.shared),
      adds: key === "risk.tier2",
      pending: runs(key, found.value) && !isAccepted(accepted(cwd), key, found.value),
    }
  );
}

/** A setting whose keys are the user's to name (`clickup.statuses`): the shared ones, with the user's own over them. */
export function settingMap(cwd: string, key: string): Record<string, unknown> {
  const map = (value: unknown) => (value !== null && typeof value === "object" && !Array.isArray(value) ? value : {});
  const own = getValue(readRepoConfig(repoIdentity(cwd).id), key);

  return { ...map(sharedValue(cwd, key)?.value), ...map(own) } as Record<string, unknown>;
}

/** Both values of a setting that only adds up (`risk.tier2`), the shared one first. */
export const settingBoth = (cwd: string, key: string): unknown[] => [
  sharedValue(cwd, key)?.value,
  getValue(readRepoConfig(repoIdentity(cwd).id), key),
];

/** Every key the file gives a value, as it is read: a name that holds a dot is quoted, since nothing reads it as nested. */
export function keysIn(value: unknown, path: string[] = []): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return path.length === 0 ? [] : [path.map((p) => (p.includes(".") ? JSON.stringify(p) : p)).join(".")];

  return Object.entries(value).flatMap(([k, v]) => keysIn(v, [...path, k]));
}

/** A shared command the user has not accepted, and the text they accepted before, when it changed. */
export interface Pending {
  key: string;
  value: string;
  before?: string;
}

/** What the team shares under a key that holds others (`clickup.statuses`, `env`), as the file nests it, with the commands there that wait for the user; undefined for none. */
export function sharedUnder(cwd: string, key: string): { value: Document; file: string; pending: string[] } | undefined {
  const shared = readShared(cwd);

  if (shared === undefined || shared.foreign !== undefined) return undefined;

  const keys = keysIn(shared.doc.toJS()).filter((k) => isShared(k) && k.startsWith(`${key}.`));

  if (keys.length === 0) return undefined;

  const doc = parseConfig("", named(shared), "");
  const own = readRepoConfig(repoIdentity(cwd).id);
  const saved = accepted(cwd);
  const pending: string[] = [];

  for (const k of keys) {
    const value = getValue(shared.doc, k);

    if (value !== "") refuseUnsafe(cwd, shared, k, value);

    setValue(doc, k, String(value));

    if (value !== "" && runs(k, value) && !isSet(getValue(own, k)) && !isAccepted(saved, k, value)) pending.push(k);
  }

  return { value: doc, file: named(shared), pending };
}

export interface SharedReport {
  file: string;
  /** Set when the file outside the repo is another's: none of it is used. */
  foreign?: string;
  /** The keys in use, those the user's own value wins over included. */
  keys: string[];
  /** Keys with no effect there: personal, of each machine, or not lathe's. */
  ignored: string[];
  /** Keys whose value lathe refuses to use, which stop what reads them. */
  refused: string[];
  pending: Pending[];
}

/** What the repo's shared settings hold and what waits for the user; undefined when it has none. */
export function sharedReport(cwd: string): SharedReport | undefined {
  const shared = readShared(cwd);

  if (shared === undefined) return undefined;

  const file = named(shared);

  if (shared.foreign !== undefined) return { file, foreign: shared.foreign, keys: [], ignored: [], refused: [], pending: [] };

  const all = keysIn(shared.doc.toJS()).filter((k) => k !== "repo");
  const own = readRepoConfig(repoIdentity(cwd).id);
  const saved = accepted(cwd);
  const refused = all.filter((key) => isShared(key) && isUnsafe(cwd, key, getValue(shared.doc, key)));
  const pending = all
    .filter((key) => isShared(key) && !refused.includes(key) && !isSet(getValue(own, key)))
    .flatMap((key) => {
      const value = getValue(shared.doc, key);

      if (value === "" || !runs(key, value) || isAccepted(saved, key, value)) return [];

      return [{ key, value: String(value), ...(Object.hasOwn(saved, key) ? { before: saved[key]! } : {}) }];
    });

  return { file, keys: all.filter(isShared), ignored: all.filter((k) => !isShared(k)), refused, pending };
}

/** Keeps the user's yes to these commands, on this machine. */
export function acceptCommands(cwd: string, commands: Pending[]): string {
  const file = acceptedFile(cwd);
  const next = { ...accepted(cwd), ...Object.fromEntries(commands.map(({ key, value }) => [key, value])) };
  const tmp = `${file}.${process.pid}.tmp`;

  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);

  return file;
}

/** Why a clone would not find the file: it is only in this checkout, or not on the repo's default branch. */
export function unreachable(cwd: string): string | undefined {
  const place = sharedPlace(cwd);

  if (place?.base === undefined) return undefined;

  const { root } = repoIdentity(cwd);

  if (textOf(cwd, place) === undefined)
    return lstatSync(join(root, REPO_FILE), { throwIfNoEntry: false }) === undefined
      ? undefined
      : `${REPO_FILE} is in this checkout and not on ${place.base}: it has no effect until it is merged`;

  const main = originHead(cwd);

  if (main === undefined || main === place.base || git(cwd, "cat-file", "-e", `refs/remotes/origin/${main}:${REPO_FILE}`).ok)
    return undefined;

  return `${REPO_FILE} is on ${place.base} and not on ${main}, the default branch, where a fresh clone looks for it: take it there too`;
}
