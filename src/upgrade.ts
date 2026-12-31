/**
 * `lth setup upgrade` (#344, ADR 0050): brings a project that already uses lathe to its places of now, its wiki where the user
 * chooses and the settings its team shares beside it. It reads where things stand each time it runs, so a run after the
 * pull request goes on from there, and one with everything in place finds nothing. Nothing changes before the user's yes.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { Document, isMap } from "yaml";
import { getValue, keyPath, parseConfig, readRepoConfig, recordEvent, setValue, updateRepoConfig } from "./config.ts";
import type { Forge } from "./contract.ts";
import { shownValue } from "./env-local.ts";
import { git, gitRaw } from "./git.ts";
import { branchName, originHead, usualName } from "./gitbase.ts";
import { commitApart } from "./gitcommit.ts";
import { repoIdentity } from "./identity.ts";
import { act, done, fail, LthError, type Result } from "./output.ts";
import { repoStateDir } from "./paths.ts";
import { hashOf, quoted, scanFiles, secondReview } from "./publish.ts";
import { basesOf, instructionsHere } from "./setup-instructions.ts";
import { acceptCommands, expand, isShared, isUnsafe, keysIn, readBase, REPO_WIKI, runs, SHARED_FILE } from "./shared.ts";
import type { Ask } from "./subagent.ts";
import { listTasks } from "./worktree.ts";
import { copyOf, digestOf, heldBy, isFree, linksOut, missingFrom, type WikiCopy, wikiAt, writeCopy } from "./upgrade-wiki.ts";
import { insideProblem, vault, vaultSettingProblem, within } from "./vault.ts";

const BRANCH = "chore/project-wiki";

const REPO_FILE = `${REPO_WIKI}/${SHARED_FILE}`;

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
interface Context {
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
function ownSettings({ cwd, id, opts }: Context): { share: string[]; stay: { key: string; why: string }[] } {
  const own = readRepoConfig(id);
  const keys = keysIn(own.toJS()).filter((key) => isShared(key) && filled(getValue(own, key)));

  const why = (key: string) =>
    opts.leave?.includes(key)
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
function repeated(cwd: string, id: string, text: string | undefined): { out: string[]; differ: string[] } {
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

/** Changes over: the place set, the repeated values out, and the user's own commands among them accepted on this machine. */
function changeOver({ cwd, id, from }: Context, out: string[], place?: string): void {
  const own = readRepoConfig(id);

  // Accepted before they leave: a run cut short here asks nothing again and loses nothing.
  acceptCommands(
    cwd,
    out.filter((key) => runs(key, getValue(own, key))).map((key) => ({ key, value: String(getValue(own, key)) })),
  );

  if (place !== undefined && from !== undefined) remember(id, from);

  updateRepoConfig(id, (doc) => {
    if (place !== undefined) setValue(doc, "vault.place", place);

    for (const key of out) {
      const parts = keyPath(key);

      doc.deleteIn(parts);

      // A map left with nothing in it says nothing.
      for (let i = parts.length - 1; i > 0; i--) {
        const at = doc.getIn(parts.slice(0, i), true);

        if (isMap(at) && at.items.length === 0) doc.deleteIn(parts.slice(0, i));
      }
    }
  });

  recordEvent(id, { command: "setup upgrade", ...(place === undefined ? {} : { place }), from, out });
}

const memory = (id: string) => join(repoStateDir(id), "wiki-before.json");

/** Keeps where the wiki was, to say later what may be removed. */
function remember(id: string, from: string): void {
  mkdirSync(dirname(memory(id)), { recursive: true, mode: 0o700 });
  writeFileSync(memory(id), JSON.stringify({ from }) + "\n", { mode: 0o600 });
}

function before(id: string): string | undefined {
  try {
    const { from } = JSON.parse(readFileSync(memory(id), "utf8")) as { from?: unknown };

    return typeof from === "string" && existsSync(from) ? from : undefined;
  } catch {
    return undefined;
  }
}

/** The commits lathe's own branches with the wiki are at, here and on origin. */
const waiting = (cwd: string) =>
  gitRaw(cwd, "for-each-ref", "--format=%(refname)", `refs/heads/${BRANCH}*`, `refs/remotes/origin/${BRANCH}*`)
    .out.split("\n")
    .filter((ref) => new RegExp(`/${BRANCH}(-\\d+)?$`).test(ref));

const shortName = (ref: string) => ref.replace(/^refs\/(heads|remotes\/origin)\//, "");

/** A name no branch has, here or on origin. */
function freeBranch(cwd: string): string {
  const taken = new Set(waiting(cwd).map(shortName));
  let name = BRANCH;

  for (let n = 2; taken.has(name); n++) name = `${BRANCH}-${n}`;

  return name;
}

/** Lathe's branches with a text of the wiki the base never had, by name: a squashed merge leaves none, as a merge does. */
function unmerged(cwd: string, base: string): string[] {
  const refs = waiting(cwd);
  const held = refs.length > 0 ? heldBy(cwd, [base]) : new Set<string>();

  return [...new Set(refs.filter((ref) => wikiAt(cwd, ref).some((text) => !held.has(text))).map(shortName))];
}

const AFTER = "once its pull request is merged: git fetch, then lth setup upgrade again";

/** The command as it is run again, with what the user chose. */
function again({ opts }: Context, more: string): string {
  const list = (flag: string, keys: string[] | undefined) => (keys?.length ? ` --${flag} ${quoted(keys.join(","))}` : "");

  return `lth setup upgrade${opts.place === undefined ? "" : ` --place ${quoted(opts.place)}`}${list("leave", opts.leave)}${list("share", opts.share)}${opts.told ? " --public" : ""}${more}`;
}

/** The preview of a step, or its go-ahead when the user approved exactly this. */
function ask(c: Context, what: string, about: string, data: Record<string, unknown>): Result | undefined {
  const hash = hashOf("setup upgrade", c.id, what, about);

  if (c.opts.approve === hash) return undefined;

  return act(
    (c.opts.approve === undefined ? "" : "the approved hash is not this preview's, so nothing was changed; ") +
      `preview: ${what}: show the user all of it, and do it only after their OK`,
    `after the user's OK: ${again(c, ` --approve ${hash}`)}`,
    { ...data, ...c.notes, hash },
  );
}

const shownSettings = (id: string, keys: string[]) => {
  const own = readRepoConfig(id);

  return keys.map((key) => ({ key, value: getValue(own, key) }));
};

/** What leaves the user's settings, for a preview. */
const leaving = ({ out, differ }: { out: string[]; differ: string[] }) => ({
  takenOut: out,
  ...(differ.length > 0 ? { yoursWin: differ } : {}),
});

/** The tasks the wiki's move finds open: their notes go on their own branches from then on. */
function openTasks(id: string): { tasks?: { issue: string; state: string; branch: string }[]; tasksNote?: string } {
  const tasks = listTasks(id)
    .filter(({ task }) => task.state !== "done" && !task.handedOver)
    .map(({ task }) => ({ issue: task.issue, state: task.state, branch: task.branch }));

  return tasks.length === 0
    ? {}
    : {
        tasks,
        tasksNote:
          "these go on as they are; from the change-over on, the note of each goes on its own branch (lth vault note <issue>), best once that branch has the base's wiki",
      };
}

/**
 * What the shared file is to hold: what the one beside the wiki has already, else the user's own settings. One of another
 * repo, or a link, stops it.
 */
function toShare(c: Context): { text?: string; written: boolean; settings: Record<string, unknown> } {
  const { id, from } = c;
  const beside = from === undefined ? undefined : join(from, SHARED_FILE);

  if (beside !== undefined && lstatSync(beside, { throwIfNoEntry: false })) {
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

    return { text, written: false, settings: { settings: text } };
  }

  const { share, stay } = ownSettings(c);
  const text = sharedText(id, share);

  return { text, written: text !== undefined, settings: { settings: shownSettings(id, share), notShared: stay } };
}

/** The wiki stays in its folder outside the repo, or gets a new one there: done at once, as no pull request stands between. */
function outside(c: Context, to: string): Result {
  const { cwd, id, from } = c;
  const moves = to !== from;
  const { text, written, settings } = toShare(c);
  const repeats = repeated(cwd, id, text);

  if (!moves && !written && repeats.out.length === 0) return nothing(c, { place: to, ...removable(before(id)) });

  const copy: WikiCopy | undefined = moves ? copyOf(from, basename(to), false) : undefined;

  if (copy && text !== undefined) copy.files.set(SHARED_FILE, Buffer.from(text));

  const stop = ask(
    c,
    moves ? `the wiki copied to ${to}, with the settings the team shares beside it` : `the settings the team shares, beside the wiki`,
    JSON.stringify([to, from, copy && digestOf(copy.files), text, repeats.out]),
    {
      place: to,
      ...(moves && from !== undefined ? { from, stays: `${from} stays as it is` } : {}),
      files: copy ? [...copy.files.keys()] : written ? [SHARED_FILE] : [],
      ...settings,
      ...leaving(repeats),
      ...(moves && from !== undefined ? broken(from, to) : {}),
    },
  );

  if (stop) return stop;

  if (copy) writeCopy(copy.files, to);
  else if (written) writeFileSync(join(to, SHARED_FILE), text!, { flag: "wx", mode: 0o644 });

  changeOver(c, repeats.out, moves ? to : undefined);

  return done({
    place: to,
    ...(copy ? { files: copy.files.size } : {}),
    ...(written ? { shared: SHARED_FILE } : {}),
    ...leaving(repeats),
    ...c.notes,
    ...removable(moves ? from : undefined),
  });
}

/** What the move leaves with nothing to lead to. */
function broken(from: string, to?: string) {
  const links = linksOut(from, to);

  return links.length === 0
    ? {}
    : { brokenLinks: links, linksNote: "these lead to other projects of the vault, and to nothing from the new place" };
}

const removable = (from: string | undefined) =>
  from === undefined ? {} : { mayRemove: from, removeNote: "nothing uses it any more: it is the user's to remove, lathe removes nothing" };

/** Nothing left to do, with what is still worth saying. */
const nothing = (c: Context, more: Record<string, unknown> = {}): Result => done({ upToDate: true, ...more, ...c.notes });

/** Leaves the files on a new branch for a pull request, once scanned and approved; the checkout is not touched. */
function toBranch(
  c: Context,
  what: string,
  start: string,
  files: Map<string, Buffer>,
  message: string,
  data: Record<string, unknown>,
  extra: string,
  then: (branch: string) => Record<string, unknown>,
): Result {
  const { cwd, id, needs, opts, root } = c;
  const paths = new Map([...files].map(([path, bytes]) => [`${REPO_WIKI}/${path}`, bytes]));
  const { findings, warning } = scanFiles(paths, cwd, needs.home);

  const named = findings.map((f) => `${f.kind} in ${f.where}`);

  if (findings.length > 0)
    return act(
      `nothing was moved: the scanner found ${named.slice(0, 5).join(", ")}${named.length > 5 ? ` and ${named.length - 5} more (findings)` : ""}, which would go in the repo`,
      "take it out of the wiki, or leave that setting out with --leave, then run it again; none is skipped",
      { findings, ...c.notes },
    );

  const forge = needs.forge();
  const readers = audience(forge);
  const others = readers !== "private";

  if (others && !opts.told)
    return act(
      `${readers === "public" ? "this repo is public" : "lathe cannot tell who reads this repo, so it counts as public"}: anyone will read the wiki, its task notes with their decisions and evidence included`,
      `say so to the user and ask again; only on their yes: ${again(c, " --public")}`,
      { visibility: readers, files: [...paths.keys()], ...data, ...c.notes },
    );

  const branch = freeBranch(cwd);
  const texts = others ? [...paths].map(([file, bytes]) => ({ file, ...readable(bytes) })) : [];
  const unread = [...paths].filter(([, bytes]) => readable(bytes).text === undefined).map(([file]) => file);
  const name = forge?.name ?? "the forge";
  const about = JSON.stringify([start === "" ? "" : branch, digestOf(paths), extra]);
  const go = opts.approve === hashOf("setup upgrade", id, what, about);
  const review =
    others && !go
      ? needs.ask
        ? secondReview(
            { name, visibility: () => readers },
            texts.map((t) => `${t.file}\n\n${t.text ?? "(not text)"}`).join("\n\n"),
            cwd,
            needs.ask,
          )
        : { ran: false as const, reason: "no agent to ask" }
      : undefined;
  const warnings = [
    warning,
    unread.length > 0 ? `WARNING: the scanner cannot read what is not text: ${unread.join(", ")}.` : undefined,
    review && !review.ran ? `WARNING: the second review did not run (${review.reason}).` : undefined,
  ].filter(Boolean);
  const warned = warnings.length > 0 ? { warning: warnings.join(" ") } : {};

  const stop = ask(c, what, about, {
    branch,
    visibility: readers,
    files: [...paths.keys()],
    ...(others ? { texts } : {}),
    ...(review ? { review } : {}),
    ...data,
    ...warned,
  });

  if (stop) return stop;

  const commit = commitApart(
    root,
    start,
    branch,
    message,
    [...paths].map(([file, text]) => ({ file, text })),
    "lth setup upgrade",
  );

  recordEvent(id, { command: "setup upgrade", branch, commit });

  return done({
    branch,
    commit,
    files: paths.size,
    next: `nothing was pushed: open its pull request; ${AFTER}`,
    ...then(branch),
    ...c.notes,
    ...warned,
  });
}

const readable = (bytes: Buffer): { text?: string; notText?: true } => {
  const text = bytes.toString("utf8");

  return /[\0\uFFFD]/.test(text) ? { notText: true } : { text };
};

function audience(forge: ReturnType<UpgradeNeeds["forge"]>): "public" | "private" | "unknown" {
  try {
    return forge?.visibility() ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** The wiki in the repo: on a branch first, and in use once the base has it (ADR 0050). */
function inside(c: Context): Result {
  const { cwd, id, from } = c;
  const base = readBase(cwd);
  const [start] = base === undefined ? [] : basesOf(cwd, base);

  if (base === undefined || start === undefined)
    return fail("no base branch to start from", "set it first: lth config set git.base <branch>", c.notes);

  const onBase = gitRaw(cwd, "cat-file", "blob", `${start}:${REPO_FILE}`);
  const hasWiki = git(cwd, "cat-file", "-e", `${start}:${REPO_WIKI}`).ok;
  const waits = unmerged(cwd, start);

  if (!onBase.ok) {
    if (waits.length > 0)
      return act(
        `the wiki waits on the branch ${waits[0]} for its pull request, and stays where it was until then`,
        `open its pull request, or delete the branch to start again; ${AFTER}`,
        { branch: waits[0], base, ...c.notes },
      );

    if (from !== undefined && hasWiki)
      return act(
        `${base} already has ${REPO_WIKI}/, and this project's wiki is in ${from}: lathe mixes neither`,
        "choose which one it is: lth config set vault.place repo, or move one of them away",
        c.notes,
      );

    const { text, settings } = toShare(c);

    if (hasWiki && text === undefined) return nothing(c, { place: "repo" });

    // With no setting to share the file still says that the wiki is here, to any clone.
    const shared = Buffer.from(text ?? `repo: ${JSON.stringify(id)}\n`);
    const { files, leftOut } = hasWiki ? { files: new Map<string, Buffer>(), leftOut: [] } : copyOf(from, basename(REPO_WIKI), true);

    files.set(SHARED_FILE, shared);

    return toBranch(
      c,
      hasWiki
        ? "the settings the team shares, on a branch for a pull request"
        : "the wiki and the settings the team shares, on a branch for a pull request",
      start,
      files,
      hasWiki ? "chore: share the project's lathe settings" : "docs: keep the project's wiki in the repo",
      {
        place: "repo",
        base,
        ...(from === undefined ? {} : { from, stays: `${from} stays as it is, and in use until the branch is merged` }),
        ...settings,
        later: "once it is merged, a second run takes out of the user's settings the values the file repeats, and uses the new place",
        ...(leftOut.length > 0 ? { leftOut } : {}),
        ...(from === undefined ? {} : broken(from)),
        ...openTasks(id),
      },
      "",
      () => ({}),
    );
  }

  const repeats = repeated(cwd, id, onBase.out);
  const old = from ?? before(id);
  const newer =
    old === undefined
      ? new Map<string, Buffer>()
      : missingFrom(cwd, copyOf(old, basename(REPO_WIKI), true).files, heldBy(cwd, [start, ...waiting(cwd)]));
  const place = c.inRepo ? undefined : "repo";
  const changes = { place: "repo", ...leaving(repeats), ...(place ? openTasks(id) : {}) };

  if (newer.size > 0) {
    // From the commit the wiki came in with, so that git merges what changed since on both sides and says what conflicts.
    const came = gitRaw(
      cwd,
      "log",
      "-1",
      "--diff-filter=A",
      "--format=%H",
      "-m",
      "--first-parent",
      start,
      "--",
      `:(top)${REPO_FILE}`,
    ).out.trim();

    return toBranch(
      c,
      `what changed in ${old} since the wiki was copied, on another branch for a pull request${place ? ", and the wiki of the repo in use" : ""}`,
      came || start,
      newer,
      "docs: bring the wiki's later changes",
      { from: old, stays: `${old} stays as it is`, ...changes },
      JSON.stringify(repeats.out),
      () => {
        changeOver(c, repeats.out, place);

        return leaving(repeats);
      },
    );
  }

  const left = old === undefined ? [] : unmerged(cwd, start);
  const said = left.length > 0 ? { waits: left } : removable(old);

  if (place === undefined && repeats.out.length === 0) return nothing(c, { place: "repo", ...said });

  const stop = ask(
    c,
    "the wiki of the repo in use, with the settings the team shares",
    JSON.stringify([place, old, repeats.out, onBase.out]),
    {
      ...(old === undefined ? {} : { from: old, stays: `${old} stays as it is` }),
      ...changes,
    },
  );

  if (stop) return stop;

  changeOver(c, repeats.out, place);

  return done({
    ...changes,
    ...said,
    next: `bring ${base} up to date in the checkout (git pull), so that the wiki's pages are there`,
    ...c.notes,
  });
}

/** `lth setup upgrade`: what is left to bring up to date, one step at a time, each through its preview. */
export function upgrade(cwd: string, opts: UpgradeOptions, needs: UpgradeNeeds): Result {
  const { id, root } = repoIdentity(cwd);
  const found = instructionsHere(cwd);
  const notes = found.there.includes("AGENTS.md")
    ? {}
    : {
        instructions: found.offer
          ? "the repo has no AGENTS.md: the setup skill writes one (lth setup instructions), on a branch of its own"
          : found.branch
            ? `the repo's AGENTS.md waits on the branch ${found.branch} for its pull request`
            : `the repo has no AGENTS.md, and lathe proposes none over ${found.there.join(", ")}`,
      };
  const odd = [...(opts.leave ?? []), ...(opts.share ?? [])].find((key) => !isShared(key));

  if (odd !== undefined) return fail(`${odd} is not a setting a team shares`, "docs/configuration.md lists them");

  const now = vault(cwd);

  if ("problem" in now) return fail(now.problem, "fix the setting with lth config set");

  const from = "project" in now && now.root === undefined ? now.project : undefined;

  if (from !== undefined && !existsSync(from) && !existsSync(dirname(from)))
    return fail(`the wiki's folder ${from} does not exist`, "mount its disk, or fix the setting, then run it again");

  const inRepo = "root" in now && now.root !== undefined;
  const c: Context = { cwd, root, id, opts, needs, notes, inRepo, ...(from !== undefined && existsSync(from) ? { from } : {}) };
  const place = opts.place ?? placeNow(c);

  if (place === undefined) return overview(c, now);

  if (place === "repo") return inside(c);

  if (inRepo)
    return act(
      "the wiki is in the repo already: lathe does not take one out",
      "docs/vault.md says how to do it by hand (Moving it)",
      notes,
    );

  if (place === "keep")
    return from === undefined
      ? act(
          "this repo has no wiki to keep its settings beside",
          again(c, "").replace(" --place 'keep'", "") + " --place repo, or a folder outside it",
          notes,
        )
      : outside(c, from);

  const to = expand(place);
  const wrong = vaultSettingProblem("vault.place", place) ?? insideProblem(cwd, place) ?? takenBy(c, to);

  return wrong ? fail(wrong, "name a new folder outside the repo: lth setup upgrade --place <folder>") : outside(c, to);
}

/** Why a folder cannot take the wiki. */
function takenBy({ from }: Context, to: string): string | undefined {
  if (!isAbsolute(to)) return `${to} is not an absolute path`;

  if (from !== undefined && to !== from && (within(from, to) || !relative(to, from).startsWith("..")))
    return `${to} and the wiki's folder ${from} are one inside the other`;

  if (!existsSync(dirname(to))) return `the folder of ${to} does not exist`;

  return to === from || isFree(to) ? undefined : `${to} is not empty: lathe writes over nothing`;
}

/** The place already chosen, by the user or by what the repo's base holds; undefined when it is theirs to choose. */
function placeNow({ cwd, from, inRepo }: Context): string | undefined {
  if (inRepo) return "repo";

  const base = readBase(cwd);
  const [start] = base === undefined ? [] : basesOf(cwd, base);

  if (start !== undefined && from !== undefined && git(cwd, "cat-file", "-e", `${start}:${REPO_FILE}`).ok) return "repo";

  if (start !== undefined && unmerged(cwd, start).length > 0) return "repo";

  return from !== undefined && existsSync(join(from, SHARED_FILE)) ? "keep" : undefined;
}

/** What the project has and what the user is asked. */
function overview(c: Context, now: ReturnType<typeof vault>): Result {
  const { id, from } = c;

  if ("none" in now && getValue(readRepoConfig(id), "vault.place") === "none")
    return nothing(c, { place: "none", why: "the user chose no wiki, and shared settings live beside one" });

  const { share, stay } = ownSettings(c);

  return act(
    "ask the user where the project's wiki lives, with the settings its team shares beside it: in the repo, in the folder it has now, or in another folder outside the repo; and which settings they do not share",
    again(c, "") +
      ` --place repo${from === undefined ? "" : " | keep"} | <folder>, with --leave <key,key> for what they do not share: it shows each step before doing it`,
    {
      wiki: from ?? "none",
      ...(from === undefined ? {} : { files: [...copyOf(from, basename(from), false).files.keys()] }),
      settings: share.map((key) => ({ key, value: shownValue(key, getValue(readRepoConfig(id), key)) })),
      notShared: stay,
      ...c.notes,
    },
  );
}
