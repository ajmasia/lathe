/**
 * The settings `lth setup upgrade` moves (#344, ADR 0050): which of the user's go in the shared file, which leave theirs once
 * it is in use, and which come back to them when a new file does not have them.
 */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Document, isMap } from "yaml";
import { getValue, keyPath, parseConfig, readRepoConfig, recordEvent, setValue, updateRepoConfig } from "./config.ts";
import type { Forge } from "./contract.ts";
import { branchName, originHead, usualName } from "./gitbase.ts";
import { LthError } from "./output.ts";
import { acceptCommands, isSet, isShared, isUnsafe, keysIn, runs, SHARED_FILE, sharedReport } from "./shared.ts";
import type { Ask } from "./subagent.ts";
import { keepMoved, movedOf } from "./upgrade-record.ts";

/** Shared only when the user asks for it by name: it may say where private data is. */
const ASKED = ["env.test_data"];

export interface UpgradeOptions {
  /** `keep`, `repo`, or a folder outside the repo. */
  place?: string;
  /** Keys the user does not share. */
  leave?: string[];
  /** Keys shared only when asked for. */
  share?: string[];
  /** The user knows that others will read the wiki. */
  told?: boolean;
  approve?: string;
}

export interface UpgradeNeeds {
  home: string;
  forge: () => Pick<Forge, "name" | "visibility"> | undefined;
  ask?: Ask;
}

/** Where things stand, and what the user asked for. */
export interface Context {
  cwd: string;
  root: string;
  id: string;
  opts: UpgradeOptions;
  needs: UpgradeNeeds;
  /** The wiki's folder outside the repo, when it is there. */
  from?: string;
  /** Whether lathe already takes the wiki to be in the repo. */
  inRepo: boolean;
  /** What is said whatever is done: the instructions that are missing, what may be removed. */
  notes: Record<string, unknown>;
}

const filled = (value: unknown) => value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The user's settings a team may share, split by what goes in the file and what stays only theirs, with why. */
export function ownSettings({ cwd, id, opts, from }: Context): { share: string[]; stay: { key: string; why: string }[] } {
  const own = readRepoConfig(id);
  const keys = keysIn(own.toJS()).filter((key) => isShared(key) && filled(getValue(own, key)));

  // What the user did not share in the place they chose is not asked about again.
  const kept = movedOf(id);
  const leave = opts.leave ?? (from !== undefined && kept.to === from ? kept.left : undefined);

  const why = (key: string) =>
    leave?.includes(key)
      ? "left out as asked"
      : isUnsafe(cwd, key, getValue(own, key))
        ? "lathe would refuse it from a shared file"
        : ASKED.includes(key) && !opts.share?.includes(key)
          ? "it may hold private data: shared only with --share"
          : undefined;

  return {
    share: keys.filter((key) => why(key) === undefined),
    stay: keys.flatMap((key) => (why(key) === undefined ? [] : [{ key, why: why(key)! }])),
  };
}

/** The shared file with these settings of the user's, as it would be written; none for a user with none to share. */
function sharedText(id: string, keys: string[]): string | undefined {
  if (keys.length === 0) return undefined;

  const own = readRepoConfig(id);
  const doc = new Document({}, { schema: "failsafe" });

  setValue(doc, "repo", id);

  for (const key of keys) {
    const value = getValue(own, key);

    setValue(doc, key, String(value));

    // A list goes as the list it is.
    if (Array.isArray(value)) doc.setIn(keyPath(key), doc.createNode(value));
  }

  return doc.toString();
}

/**
 * The user's values a shared file repeats, which leave their settings so that the team's later changes reach them; and
 * those that differ, which stay and win. A base that is not the default one stays: it says where the file is read from.
 */
export function repeated(cwd: string, id: string, text: string | undefined): { out: string[]; differ: string[] } {
  if (text === undefined) return { out: [], differ: [] };

  const own = readRepoConfig(id);
  const shared = parseConfig(text, SHARED_FILE, "fix the shared settings, then run it again");
  const keys = keysIn(shared.toJS()).filter((key) => isShared(key) && filled(getValue(own, key)));

  const reads = (key: string) => key === "git.base" && branchName(cwd, String(getValue(own, key))) !== (originHead(cwd) ?? usualName(cwd));

  return {
    out: keys.filter((key) => !reads(key) && filled(getValue(shared, key)) && same(getValue(own, key), getValue(shared, key))),
    differ: keys.filter((key) => !same(getValue(own, key), getValue(shared, key))),
  };
}

/** Takes a key out, with the maps it leaves empty. */
function remove(doc: Document, key: string): void {
  const parts = keyPath(key);

  doc.deleteIn(parts);

  for (let i = parts.length - 1; i > 0; i--) {
    const at = doc.getIn(parts.slice(0, i), true);

    if (isMap(at) && at.items.length === 0) doc.deleteIn(parts.slice(0, i));
  }
}

/** Changes over: the place set, the repeated values out, and the user's own commands among them accepted on this machine. */
export function changeOver(c: Context, out: string[], place?: string, keep: string[] = []): void {
  const { cwd, id, from } = c;
  const own = readRepoConfig(id);
  const beside = keep.length > 0 ? parseConfig(besideText(c)!, SHARED_FILE, "fix the file, then run it again") : undefined;

  // Accepted before they leave: a run cut short here asks nothing again and loses nothing.
  acceptCommands(
    cwd,
    out.filter((key) => runs(key, getValue(own, key))).map((key) => ({ key, value: String(getValue(own, key)) })),
  );

  if (place !== undefined && from !== undefined) keepMoved(id, { from });

  updateRepoConfig(id, (doc) => {
    if (place !== undefined) setValue(doc, "vault.place", place);

    for (const key of keep) doc.setIn(keyPath(key), doc.createNode(getValue(beside!, key)));

    for (const key of out) remove(doc, key);
  });

  recordEvent(id, { command: "setup upgrade", ...(place === undefined ? {} : { place }), from, out });
}

const shownSettings = (id: string, keys: string[]) => {
  const own = readRepoConfig(id);

  return keys.map((key) => ({ key, value: getValue(own, key) }));
};

/** What leaves the user's settings, for a preview. */
export const leaving = ({ out, differ }: { out: string[]; differ: string[] }) => ({
  takenOut: out,
  ...(differ.length > 0 ? { yoursWin: differ } : {}),
});

/** The shared file beside the wiki outside the repo, when it has one: another repo's, or a link, stops what reads it. */
export function besideText({ id, from }: Context): string | undefined {
  const beside = from === undefined ? undefined : join(from, SHARED_FILE);

  if (beside === undefined || !lstatSync(beside, { throwIfNoEntry: false })) return undefined;

  if (lstatSync(beside).isSymbolicLink())
    throw new LthError(`${beside} is a link: lathe writes nothing through one`, "replace the link with the file itself");

  const text = readFileSync(beside, "utf8");
  const repo = getValue(parseConfig(text, beside, "fix the file, then run it again"), "repo");

  if (repo !== id)
    throw new LthError(
      `${beside} holds the settings of ${typeof repo === "string" ? repo : "no repo"}, not of ${id}`,
      "give this repo a folder of its own, or fix the file's repo",
      3,
    );

  return text;
}

/**
 * What the shared file is to hold: what the one beside the wiki has, less what the user leaves out and, on its way to a
 * repo, what is shared only when asked for; with none there, the user's own settings.
 */
export function toShare(c: Context, inRepo: boolean): { text?: string; written: boolean; settings: Record<string, unknown> } {
  const { id, opts } = c;
  const beside = besideText(c);

  if (beside === undefined) {
    const { share, stay } = ownSettings(c);
    const text = sharedText(id, share);

    return { text, written: text !== undefined, settings: { settings: shownSettings(id, share), notShared: stay } };
  }

  const doc = parseConfig(beside, SHARED_FILE, "fix the file, then run it again");
  const out = keysIn(doc.toJS()).filter(
    (key) => isShared(key) && (opts.leave?.includes(key) || (inRepo && ASKED.includes(key) && !opts.share?.includes(key))),
  );

  for (const key of out) remove(doc, key);

  return {
    text: out.length === 0 ? beside : doc.toString(),
    written: false,
    settings: {
      settings: keysIn(doc.toJS())
        .filter((key) => key !== "repo")
        .map((key) => ({ key, value: getValue(doc, key) })),
      notShared: out.map((key) => ({ key, why: "it stays out of the file in the new place" })),
    },
  };
}

/**
 * The settings the file beside the old wiki shared and the new one does not, which would be lost to the user: they become
 * their own. A command not accepted yet is none, as it would then run without their yes.
 */
export function keptOwn(c: Context, text: string | undefined): string[] {
  const beside = besideText(c);

  if (beside === undefined) return [];

  const old = parseConfig(beside, SHARED_FILE, "fix the file, then run it again");
  const next = parseConfig(text ?? "", SHARED_FILE, "fix the shared settings, then run it again");
  const own = readRepoConfig(c.id);
  const waits = new Set(sharedReport(c.cwd)?.pending.map(({ key }) => key));

  return keysIn(old.toJS()).filter(
    (key) =>
      isShared(key) &&
      !waits.has(key) &&
      !isUnsafe(c.cwd, key, getValue(old, key)) &&
      !isSet(getValue(own, key)) &&
      !filled(getValue(next, key)),
  );
}

export const keeping = (keys: string[]) => (keys.length === 0 ? {} : { becomeYours: keys });
