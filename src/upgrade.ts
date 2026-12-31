/**
 * `lth setup upgrade` (#360, ADR 0050): brings a project that already uses lathe to its places of now, its wiki where the user
 * chooses and the settings its team shares beside it. It reads where things stand each time it so a run after the
 * pull request goes on from there, and one with everything in place finds nothing. Nothing changes before the user's yes.
 */
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { getValue, readRepoConfig, recordEvent } from "./config.ts";
import { shownValue } from "./env-local.ts";
import { git, gitRaw } from "./git.ts";
import { commitApart } from "./gitcommit.ts";
import { repoIdentity } from "./identity.ts";
import { act, done, fail, type Result } from "./output.ts";
import { asText, hashOf, quoted, scanFiles, secondReview } from "./publish.ts";
import { basesOf, instructionsHere } from "./setup-instructions.ts";
import { expand, isShared, readBase, REPO_WIKI, SHARED_FILE } from "./shared.ts";
import { listTasks } from "./worktree.ts";
import {
  copyOf,
  digestOf,
  heldBy,
  idsOf,
  isFree,
  linksOut,
  missingFrom,
  pathsIn,
  type WikiCopy,
  wikiAt,
  writeCopy,
} from "./upgrade-wiki.ts";
import { keepMoved, movedOf } from "./upgrade-record.ts";
import { insideProblem, vault, vaultSettingProblem, within } from "./vault.ts";
import {
  besideKeys,
  besideText,
  changeOver,
  type Context,
  keeping,
  keptOwn,
  leaving,
  ownSettings,
  repeated,
  toShare,
  type UpgradeNeeds,
  type UpgradeOptions,
  inVain,
  whyNot,
  withMore,
  yoursOnly,
} from "./upgrade-settings.ts";

const BRANCH = "chore/project-wiki";

const REPO_FILE = `${REPO_WIKI}/${SHARED_FILE}`;

/** Where the wiki was before the place it has now, while the folder is still there. */
function before({ id, from }: Context): string | undefined {
  const old = movedOf(id).from;

  return old !== undefined && old !== from && existsSync(old) ? old : undefined;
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

/** What a commit has of a wiki in the repo: its shared file, and anything beside it. */
const wikiIn = (cwd: string, ref: string) => ({
  shared: git(cwd, "cat-file", "-e", `${ref}:${REPO_FILE}`).ok,
  pages: wikiAt(cwd, ref).some((text) => !text.startsWith(`${REPO_FILE}@`)),
});

/**
 * Lathe's branches with a text of the wiki the base never had, by name: a merge leaves none, squashed or not. One merged
 * with changes, or closed, looks as one that waits: only its removal says that it is over, and then what it had is told.
 */
function unmerged(cwd: string, base: string): string[] {
  const refs = waiting(cwd);
  const held = refs.length > 0 ? heldBy(cwd, [base]) : new Set<string>();

  return [...new Set(refs.filter((ref) => wikiAt(cwd, ref).some((text) => !held.has(text))).map(shortName))];
}

const OVER = "if it was merged with changes, or closed, delete the branch here and on origin (git fetch --prune), then run it again";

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

/** What was asked by name and cannot be done stops the step, before anything is written. */
function cannot(c: Context, text: string | undefined, lose: string[]): Result | undefined {
  const vain = inVain(c, text);

  if (vain.length > 0)
    return act(
      `not shared: ${vain.map(({ key, why }) => `${key}, as ${why}`).join("; ")}`,
      "run it again without --share for them",
      c.notes,
    );

  return lose.length === 0
    ? undefined
    : act(
        `the new place would lose ${lose.join(", ")}: the old file shares it, and it cannot be beside your own setting of the same name (#359)`,
        "share it too (run it again without --leave for it), or change your own first",
        c.notes,
      );
}

/** The wiki stays in its folder outside the repo, or gets a new one there: done at once, as no pull request stands between. */
function outside(c: Context, to: string): Result {
  const { cwd, id, from, opts } = c;
  const moves = to !== from;

  const theirs = moves ? [] : besideKeys(c).filter((key) => opts.leave?.includes(key));

  if (theirs.length > 0)
    return act(
      `${join(to, SHARED_FILE)} shares ${theirs.join(", ")} already: the team may be using it`,
      "take it out of the file by hand if they are not",
      c.notes,
    );

  const { text, written, settings } = toShare(c, false);
  const repeats = repeated(cwd, id, text);
  const { keep, lose } = moves ? keptOwn(c, text) : { keep: [], lose: [] };
  const no = cannot(c, text, lose);

  if (no) return no;

  // With nothing to share no file says that the place was chosen: lathe keeps that it was.
  const chosen = text !== undefined || movedOf(id).to === to;

  const { left } = ownSettings(c);

  if (!moves && !written && chosen && repeats.out.length === 0) {
    // Nothing to write, but the user chose the place, or said what they do not share: neither is asked again.
    if (opts.place !== undefined || opts.leave?.length) keepMoved(id, { to, left, copied: undefined, shared: undefined });

    return nothing(c, { place: to, ...removable(before(c)) });
  }

  const copy: WikiCopy | undefined = moves ? copyOf(from, basename(to), false) : undefined;

  if (copy && text !== undefined) copy.files.set(SHARED_FILE, Buffer.from(text));

  const stop = ask(
    c,
    moves
      ? `the wiki copied to ${to}, with the settings the team shares beside it`
      : written
        ? "the settings the team shares, beside the wiki"
        : `the wiki in ${to}, where it is`,
    JSON.stringify([to, from, copy && digestOf(copy.files), text, repeats.out, keep]),
    {
      place: to,
      ...(moves && from !== undefined ? { from, stays: `${from} stays as it is` } : {}),
      files: copy ? [...copy.files.keys(), ...copy.leftOut] : written ? [SHARED_FILE] : [],
      ...settings,
      ...leaving(repeats),
      ...keeping(keep),
      ...(moves && from !== undefined ? broken(from, to) : {}),
    },
  );

  if (stop) return stop;

  if (copy) writeCopy(copy, from, to);
  else if (written) {
    const file = join(to, SHARED_FILE);

    writeFileSync(`${file}.tmp`, text!, { flag: "wx", mode: 0o644 });
    renameSync(`${file}.tmp`, file);
  }

  changeOver(c, repeats.out, moves ? to : undefined, keep);
  // A branch left for the repo before no longer says where the wiki goes.
  keepMoved(id, { to, left, copied: undefined, shared: undefined });

  return done({
    place: to,
    ...(copy ? { files: copy.files.size } : {}),
    ...(written ? { shared: SHARED_FILE } : {}),
    ...leaving(repeats),
    ...keeping(keep),
    ...c.notes,
    ...removable(moves ? from : undefined),
  });
}

/** What the move leaves with nothing to lead to. */
function broken(from: string, to?: string, only?: Map<string, Buffer>) {
  const links = linksOut(from, to).filter(({ file }) => only === undefined || only.has(file));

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
  const texts = others ? [...paths].map(([file, bytes]) => ({ file, ...shownText(file, bytes) })) : [];
  const unread = [...paths].filter(([file, bytes]) => asText(file, bytes) === undefined).map(([file]) => file);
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

/** A file's text for a preview, or that it has none. */
function shownText(file: string, bytes: Buffer): { text?: string; notText?: true } {
  const text = asText(file, bytes);

  return text === undefined ? { notText: true } : { text };
}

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
  const { pages } = wikiIn(cwd, start);

  // A file of settings the team shared first is no wiki: the user's own still has to go in.
  if (!onBase.ok || (from !== undefined && !pages)) return bringIn(c, base, start, onBase.ok ? onBase.out : undefined, pages);

  const theirs = mixes(c, start);

  if (theirs.length > 0)
    return act(
      `${base} already has a wiki that did not come from ${from}, which has ${theirs.length} files it lacks: lathe never mixes two wikis, and changed nothing`,
      "keep yours where it is (lth setup upgrade --place keep), or take its pages to the repo by hand on a branch, then lth config set vault.place repo",
      { from, base, onlyYours: theirs, ...c.notes },
    );

  const left = unmerged(cwd, start);

  // The user's own pages may be only there: the old wiki stays in use until the base has them.
  if (!c.inRepo && left.length > 0)
    return act(
      `the wiki stays where it was: the branch ${left[0]} has pages that ${base} never had`,
      `merge its pull request, git fetch, then run it again; ${OVER}`,
      { branch: left[0], base, ...c.notes },
    );

  const repeats = repeated(cwd, id, onBase.out);
  const { keep, lose } = c.inRepo ? { keep: [], lose: [] } : keptOwn(c, onBase.out);
  const vain = inVain(c, onBase.out);

  if (!c.inRepo && vain.length > 0)
    return act(
      `not shared in this step: ${vain.map(({ key }) => key).join(", ")}`,
      "change over first (run it again without --share), then share them",
      c.notes,
    );

  const old = from ?? before(c);
  const { newer, both, dropped, gone, leftOut } =
    old === undefined ? { newer: new Map<string, Buffer>(), both: [], dropped: [], gone: [], leftOut: [] } : since(c, old, start);
  const only = c.inRepo ? yoursOnly(id, onBase.out) : [];
  const place = c.inRepo ? undefined : "repo";
  const changes = {
    place: "repo",
    ...leaving(repeats),
    ...keeping(keep),
    ...(lose.length > 0
      ? { notKept: lose, notKeptNote: "the old file shares these, and they cannot be beside your own setting of the same name (#359)" }
      : {}),
    ...(place ? openTasks(id) : {}),
  };

  const reviewed = {
    ...(dropped.length === 0
      ? {}
      : {
          onlyThere: dropped,
          onlyThereNote: "copied, and changed or taken out before the repo had them: only the old folder has these texts",
        }),
    ...(both.length === 0
      ? {}
      : {
          byHand: both,
          byHandNote:
            "the pull request's review changed or took these out, and they changed in the old folder too: lathe takes none, as that would undo the review; what is new in them goes in by hand",
        }),
    ...(leftOut.length === 0
      ? {}
      : { neverCopied: leftOut, neverCopiedNote: "no part of the wiki in the repo: only the old folder has them" }),
    ...(gone.length === 0
      ? {}
      : { stillInRepo: gone, stillInRepoNote: "taken out or renamed in the old folder since the copy: the repo keeps them" }),
  };

  if (newer.size > 0 && vain.length > 0)
    return act(
      `not shared in this step: ${vain.map(({ key }) => key).join(", ")}, as ${old} has pages to bring first`,
      "run it again without --share, then share them",
      c.notes,
    );

  if (newer.size > 0) {
    return toBranch(
      c,
      `what ${old} has that the repo never held, on another branch for a pull request${place ? ", and the wiki of the repo in use" : ""}`,
      came(cwd, start),
      newer,
      "docs: bring the wiki's later changes",
      { from: old, stays: `${old} stays as it is`, ...changes, ...reviewed, ...broken(old!, undefined, newer) },
      JSON.stringify([repeats.out, keep]),
      () => {
        changeOver(c, repeats.out, place, keep);
        // As the first copy is: what this pull request's review takes out is not proposed again.
        keepMoved(id, { copied: { ...movedOf(id).copied, ...idsOf(cwd, newer) } });

        return { ...leaving(repeats), ...reviewed };
      },
    );
  }

  const more = c.inRepo ? only.filter((key) => c.opts.share?.includes(key)) : [];

  const refused = vain.filter(({ key }) => !more.includes(key) || whyNot(cwd, id, onBase.out, key) !== undefined);

  if (refused.length > 0)
    return act(
      `not shared: ${refused.map(({ key, why }) => `${key}, as ${why}`).join("; ")}`,
      "leave it as yours, or change it first",
      c.notes,
    );

  if (more.length > 0 && left.length > 0)
    return act(
      `not shared yet: the branch ${left[0]} waits, and both would write ${REPO_FILE}`,
      `merge its pull request, git fetch, then run it again; ${OVER}`,
      { waits: left, ...c.notes },
    );

  if (more.length > 0) {
    const files = new Map([[SHARED_FILE, Buffer.from(withMore(id, onBase.out, more))]]);

    return toBranch(
      c,
      "more settings for the team, on a branch for a pull request",
      start,
      files,
      "chore: share more of the project's lathe settings",
      { place: "repo", base, settings: more.map((key) => ({ key, value: getValue(readRepoConfig(id), key) })) },
      "",
      () => ({}),
    );
  }

  const said = {
    ...reviewed,
    ...(only.length > 0 ? { yoursOnly: only } : {}),
    ...(left.length > 0 ? { waits: left, waitsNote: OVER } : removable(old)),
  };

  if (place === undefined && repeats.out.length === 0) return nothing(c, { place: "repo", ...said });

  const stop = ask(
    c,
    "the wiki of the repo in use, with the settings the team shares",
    JSON.stringify([place, old, repeats.out, keep, onBase.out]),
    { ...(old === undefined ? {} : { from: old, stays: `${old} stays as it is` }), ...changes, ...reviewed },
  );

  if (stop) return stop;

  changeOver(c, repeats.out, place, keep);

  return done({
    ...changes,
    ...said,
    next: `bring ${base} up to date in the checkout (git pull), so that the wiki's pages are there`,
    ...c.notes,
  });
}

/**
 * The commit the wiki came into the base with: a branch from there lets git merge what changed since on both sides, and say
 * what conflicts.
 */
function came(cwd: string, start: string): string {
  const touched = gitRaw(cwd, "log", "--reverse", "--format=%H", "--first-parent", start, "--", `:(top)${REPO_WIKI}`).out.split("\n");

  return touched.find((commit) => commit !== "" && wikiIn(cwd, commit).pages) ?? start;
}

/**
 * What a wiki of the user's own has that the base's never had, when that one did not come from theirs: a colleague's. One is
 * theirs when lathe copied it and the base has a page of that copy.
 */
function mixes(c: Context, start: string): string[] {
  const { cwd, id, from } = c;

  if (from === undefined) return [];

  const held = heldBy(cwd, [start]);
  const { copied } = movedOf(id);
  const mine = (path: string) => ![SHARED_FILE, ...SCAFFOLD].includes(path);

  if (copied !== undefined) {
    const pages = Object.entries(copied).filter(([path]) => mine(path));

    if (pages.length === 0 || pages.some(([path, blob]) => held.has(`${REPO_WIKI}/${path}@${blob}`))) return [];
  }

  return [...missingFrom(cwd, copyOf(from, basename(REPO_WIKI), true).files, held).keys()].filter(
    (path) => mine(path) || existsSync(join(from, path)),
  );
}

/** What lathe gives any wiki in a repo. */
const SCAFFOLD = ["AGENTS.md", ".gitignore"];

/**
 * What the old place has that the repo lacks: what was written since the copy, and what was copied but the pull request
 * changed or left out, which is told and never brought back. What lathe adds to a wiki in a repo is neither.
 */
function since(
  { cwd, id, inRepo }: Context,
  old: string,
  start: string,
): { newer: Map<string, Buffer>; both: string[]; dropped: string[]; gone: string[]; leftOut: string[] } {
  const { files, leftOut } = copyOf(old, basename(REPO_WIKI), true);
  const copied = movedOf(id).copied ?? {};
  const mine = new Map([...files].filter(([path]) => !SCAFFOLD.includes(path) || existsSync(join(old, path))));
  const lacks = missingFrom(cwd, mine, heldBy(cwd, [start, ...waiting(cwd)]));
  const ids = idsOf(cwd, lacks);
  const isCopied = (path: string) => Object.hasOwn(copied, path) && copied[path] === ids[path];

  // What the base itself went through, without the commits a merge brought: a copied text it never had was reviewed away.
  const had = heldBy(cwd, [start], ["--first-parent"]);
  const isReviewed = (path: string) => Object.hasOwn(copied, path) && !had.has(`${REPO_WIKI}/${path}@${copied[path]}`);

  return {
    leftOut,
    newer: new Map([...lacks].filter(([path]) => !isCopied(path) && !isReviewed(path))),
    both: [...lacks.keys()].filter((path) => !isCopied(path) && isReviewed(path)),
    dropped: [...lacks.keys()].filter(isCopied),
    // Taken out or renamed there since the copy, and still in the repo.
    gone: inRepo
      ? []
      : Object.keys(copied).filter(
          (path) => path !== SHARED_FILE && !files.has(path) && git(cwd, "cat-file", "-e", `${start}:${REPO_WIKI}/${path}`).ok,
        ),
  };
}

/** The first step: the wiki, or only its settings where the repo has one, on a branch from the base. */
function bringIn(c: Context, base: string, start: string, shared: string | undefined, pages: boolean): Result {
  const { cwd, id, from } = c;
  const [waits] = unmerged(cwd, start);

  if (waits !== undefined)
    return act(
      movedOf(id).copied !== undefined || c.inRepo
        ? `the wiki waits on the branch ${waits} for its pull request, and stays where it was until then`
        : `the branch ${waits} already brings a wiki to the repo, and not from here: a colleague's, or the user's own from another machine`,
      `open its pull request, or delete the branch to start again if it is the user's; ${AFTER}`,
      { branch: waits, base, ...c.notes },
    );

  if (from !== undefined && pages)
    return act(
      `${base} already has ${REPO_WIKI}/, and this project's wiki is in ${from}: lathe mixes neither`,
      "choose which one it is: lth config set vault.place repo, or move one of them away",
      c.notes,
    );

  const { text, settings } = shared === undefined ? toShare(c, true) : { text: shared, settings: { sharedAlready: REPO_FILE } };

  const no = cannot(c, text, from === undefined ? [] : keptOwn(c, text).lose);

  if (no) return no;

  const { left } = ownSettings(c);

  if (pages && text === undefined) {
    if (c.opts.leave?.length) keepMoved(id, { to: "repo", left });

    return nothing(c, { place: "repo" });
  }

  const { files, leftOut } = pages ? { files: new Map<string, Buffer>(), leftOut: [] } : copyOf(from, basename(REPO_WIKI), true);

  // With no setting to share the file still says that the wiki is here, to any clone; the team's own stays as it is.
  if (shared === undefined) files.set(SHARED_FILE, Buffer.from(text ?? `repo: ${JSON.stringify(id)}\n`));
  else files.delete(SHARED_FILE);

  return toBranch(
    c,
    pages
      ? "the settings the team shares, on a branch for a pull request"
      : "the wiki and the settings the team shares, on a branch for a pull request",
    start,
    files,
    pages ? "chore: share the project's lathe settings" : "docs: keep the project's wiki in the repo",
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
    () => {
      keepMoved(
        id,
        pages
          ? { to: "repo", left }
          : { to: undefined, left, copied: idsOf(cwd, files), shared: shared === undefined ? besideText(c) : undefined },
      );

      return {};
    },
  );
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
            : `the repo has no AGENTS.md, and lathe never changes ${found.there.join(", ")}: to add it, move that text to an AGENTS.md by hand, on a branch, and have ${found.there[0]} import it`,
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
function placeNow(c: Context): string | undefined {
  const { cwd, id, from, inRepo } = c;

  if (inRepo) return "repo";

  const base = readBase(cwd);
  const [start] = base === undefined ? [] : basesOf(cwd, base);

  const copied = movedOf(id).copied !== undefined;
  const chose = from !== undefined && movedOf(id).to === from;

  // A colleague's wiki there chooses nothing for a user with pages of their own, nor for one who kept theirs outside.
  if (start !== undefined && (from !== undefined || copied) && !chose) {
    const there = wikiIn(cwd, start);

    if (there.shared && there.pages && mixes(c, start).length === 0) return "repo";

    if (copied && unmerged(cwd, start).length > 0) return "repo";
  }

  return from !== undefined && (existsSync(join(from, SHARED_FILE)) || movedOf(id).to === from) ? "keep" : undefined;
}

/** What the project has and what the user is asked. */
function overview(c: Context, now: ReturnType<typeof vault>): Result {
  const { id, from } = c;

  if ("none" in now && getValue(readRepoConfig(id), "vault.place") === "none")
    return nothing(c, { place: "none", why: "the user chose no wiki, and shared settings live beside one" });

  const { share, stay } = ownSettings(c);
  const base = readBase(c.cwd);
  const [start] = base === undefined ? [] : basesOf(c.cwd, base);
  const there = start !== undefined && wikiIn(c.cwd, start);
  const theirs = there && there.shared && there.pages ? mixes(c, start!) : [];
  const places = [...(theirs.length > 0 ? [] : ["repo"]), ...(from === undefined ? [] : ["keep"])];

  return act(
    `ask the user where the project's wiki lives, with the settings its team shares beside it: ${theirs.length > 0 ? "" : "in the repo, "}${from === undefined ? "" : "in the folder it has now, "}or in ${from === undefined ? "a" : "another"} folder outside the repo; and which settings they do not share` +
      (theirs.length > 0 ? `; ${base} already has a wiki that did not come from theirs (onlyYours), and lathe never mixes two` : ""),
    again(c, "") +
      ` --place ${places.join(" | ")} | <folder>, with --leave <key,key> for what they do not share: it shows each step before doing it`,
    {
      wiki: from ?? "none",
      ...(theirs.length > 0 ? { onlyYours: theirs } : {}),
      ...(from === undefined ? {} : { files: pathsIn(from) }),
      settings: share.map((key) => ({ key, value: shownValue(key, getValue(readRepoConfig(id), key)) })),
      notShared: stay,
      ...c.notes,
    },
  );
}
