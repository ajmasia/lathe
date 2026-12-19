import type { Relations, Tracker } from "./contract.ts";
import { recordEvent } from "./events.ts";
import { repoIdentity } from "./identity.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { hashOf, quoted } from "./publish.ts";
import { blockedLines, withBlockedLine } from "./relations.ts";

/**
 * An issue's blockers, parent and children (#147): read beside the issue, recorded directly, as labels
 * are, since they carry no text; a blocker the tracker keeps only in the body goes through the preview.
 */

/** The issue's relations, or why they could not be read: reading the issue never fails for them. */
export function relationsOf(tracker: Tracker, id: string): { relations: Relations } | { relationsWarning: string } {
  try {
    return { relations: tracker.relations(id) };
  } catch (e) {
    return { relationsWarning: `its blockers, parent and children could not be read: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Ids given to link: none empty, none twice on both sides, none the issue itself. */
function checkIds(id: string, add: string[], remove: string[], what: string) {
  if (add.length === 0 && remove.length === 0)
    throw new LthError(`no ${what} to record or remove`, `give --by <issue> or --remove <issue>`);

  const both = add.filter((a) => remove.includes(a));

  if (both.length > 0) throw new LthError(`${both.join(", ")} is both recorded and removed`, "record it or remove it, not both");

  if ([...add, ...remove].includes(id)) throw new LthError(`issue ${id} cannot block itself`, "name another issue", 3);
}

/**
 * `lth issue block`: records the blockers given with `--by` and takes away the ones given with
 * `--remove`, directly. Where the tracker keeps them only as `Blocked by #N` lines in the body, the body
 * with those lines is a preview, and changes only with its approved hash.
 */
export function blockIssue(tracker: Tracker, id: string, by: string[], remove: string[], approve: string | undefined, cwd: string): Result {
  checkIds(id, by, remove, "blocker");

  if (tracker.readOnly) throw new LthError(`${tracker.name} is read-only`, "change it through a tracker that can write");

  const again = `lth issue block ${quoted(id)}${by.map((b) => ` --by ${quoted(b)}`).join("")}${remove.map((r) => ` --remove ${quoted(r)}`).join("")}`;
  const repo = repoIdentity(cwd).id;

  const lines = () => {
    const before = tracker.fetchIssue(id).body;
    const after = remove.reduce(
      (body, r) => withBlockedLine(body, r, true),
      by.reduce((body, b) => withBlockedLine(body, b, false), before),
    );

    // Only the lines that change are shown: the rest of the body may be someone else's text, never
    // handed to the agent unscreened. The hash still covers the whole body.
    const was = blockedLines(before);
    const now = blockedLines(after);
    const change = {
      added: now.filter((b) => !was.includes(b)).map((b) => `Blocked by #${b}`),
      removed: was.filter((b) => !now.includes(b)).map((b) => `Blocked by #${b}`),
    };

    return { before, after, change, hash: hashOf(tracker.name, repo, id, `block\0${after}`) };
  };

  if (approve === undefined) {
    const inBody = [...by.map((b) => tracker.block(id, b, false)), ...remove.map((r) => tracker.block(id, r, true))].includes("body");

    if (!inBody) return done({ tracker: tracker.name, issue: id, ...relationsOf(tracker, id) });

    const { before, after, change, hash } = lines();

    if (after === before) return done({ tracker: tracker.name, issue: id, ...relationsOf(tracker, id) });

    return act(
      `${tracker.name} keeps blockers here only as Blocked by lines in the body: preview: show the user these lines, added at the end of the body or taken out of it, and change it only after their OK`,
      `after the user's OK: ${again} --approve ${hash}`,
      { tracker: tracker.name, repo, issue: id, ...change, hash },
    );
  }

  const { before, after, change, hash } = lines();

  if (approve !== hash)
    return act("the body, issue, tracker or repo differs from its preview, so nothing was changed", `preview it again: ${again}`, {
      tracker: tracker.name,
      repo,
      issue: id,
      ...change,
      hash,
    });

  const url = after === before ? undefined : tracker.editIssue(id, { body: after }).url;
  let warning: string | undefined;

  try {
    recordEvent(cwd, { event: "published", kind: "edit", tracker: tracker.name, issue: id, hash, ...(url ? { url } : {}) });
  } catch (e) {
    warning = `changed, but not recorded in the event log (${e instanceof Error ? e.message : String(e)})`;
  }

  return done({ tracker: tracker.name, issue: id, hash, ...relationsOf(tracker, id), ...(warning ? { warning } : {}) });
}

/**
 * `lth issue parent`: makes the issue a child of `--to`, or with `--remove <parent>` leaves it with
 * none, directly; removing a parent it does not have is refused, naming the one it has.
 */
export function parentIssue(tracker: Tracker, id: string, to: string | undefined, remove: string[]): Result {
  if ((to === undefined) === (remove.length === 0) || remove.length > 1)
    throw new LthError("give the parent to set or the one to remove", `lth issue parent ${id} --to <issue> | --remove <issue>`);

  if (to === id || remove.includes(id)) throw new LthError(`issue ${id} cannot be its own parent`, "name another issue", 3);

  if (tracker.readOnly) throw new LthError(`${tracker.name} is read-only`, "change it through a tracker that can write");

  if (to !== undefined) {
    tracker.setParent(id, to);

    return done({ tracker: tracker.name, issue: id, ...relationsOf(tracker, id) });
  }

  const now = tracker.relations(id).parent;

  if (now !== remove[0])
    return act(
      `issue ${id}'s parent is ${now ?? "none"}, not ${remove[0]}`,
      now === null ? "it has no parent to remove" : `lth issue parent ${quoted(id)} --remove ${quoted(now)}`,
    );

  tracker.setParent(id, null);

  return done({ tracker: tracker.name, issue: id, ...relationsOf(tracker, id) });
}
