/** `lth issue create`: a new issue published through the scanner, the second review and the user's preview. */
import type { Tracker } from "./contract.ts";
import { recordEvent } from "./events.ts";
import { repoIdentity } from "./identity.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { withBlockedLine } from "./relations.ts";
import type { Ask } from "./subagent.ts";
import { RECOVER, hashOf, mentionsInText, quoted, readBody, resolvePeople, scanParts, secondReview } from "./publish.ts";
import { createdBefore } from "./publish-comment.ts";

/**
 * Creates an issue in two steps, as a comment is published: the scanner on the title and the body,
 * labels the repo does not have refused, the second review where the repo is not private, then the
 * exact title, body and labels with their hash, exit 3, nothing created. With the approved hash: created
 * once; the same hash again answers with the issue it created.
 */
export function publishIssue(
  tracker: Tracker,
  issue: { title: string; file: string; labels: string[]; assignees?: string[]; blockedBy?: string[]; parent?: string },
  approve: string | undefined,
  cwd: string,
  home: string,
  ask: Ask,
): Result {
  const { title, file, labels, assignees: asked = [], blockedBy = [], parent } = issue;
  const text = readBody(file, "the issue's body");
  const repo = repoIdentity(cwd).id;
  // The people, as ids, are part of what is approved: a name that later meant someone else would not match.
  const assignees = resolvePeople(tracker, asked);
  const ids = assignees.map((p) => p.id);
  // Its blockers and parent are part of what is approved too, each only when given.
  const links = { ...(blockedBy.length > 0 ? { blockedBy } : {}), ...(parent === undefined ? {} : { parent }) };
  // With nobody assigned and no links, the form it had (NUL-separated, which a JSON text never holds), so one created before is found.
  const hash = hashOf(
    tracker.name,
    repo,
    "new",
    ids.length > 0 || Object.keys(links).length > 0
      ? JSON.stringify({ title, labels, text, ...(ids.length > 0 ? { assignees: ids } : {}), ...links })
      : `${title}\0${labels.join("\n")}\0${text}`,
  );
  const before = createdBefore(repo, hash);

  // Approved and created already: the same answer again, whatever changed in the repo since.
  if (approve === hash && before) return done({ tracker: tracker.name, ...before, hash, created: false });

  const { findings, warning } = scanParts(
    [
      { where: "the title", text: title },
      { where: "the body", text },
    ],
    cwd,
    home,
  );

  if (findings.length > 0) {
    const list = findings.map((f) => `${f.kind} in ${f.where}`).join("; ");

    return act(`This issue would publish ${list}`, RECOVER);
  }

  // Each blocker and the parent must be an issue the tracker can link, before anything is shown or approved.
  if (!before) {
    for (const link of [...blockedBy, ...(parent === undefined ? [] : [parent])]) {
      try {
        tracker.relations(link);
      } catch (e) {
        return act(
          `${JSON.stringify(link)} cannot be linked on ${tracker.name}: ${e instanceof Error ? e.message : String(e)}`,
          "name each blocker and the parent by an issue the tracker has, such as 8",
        );
      }
    }
  }

  // An issue already created keeps its labels: one renamed since must not hide that it exists.
  const known = labels.length > 0 && !before ? tracker.labels() : labels;
  // GitHub names labels without case: `Bug` is the repo's `bug`, and the issue gets the repo's own name.
  const named = labels.map((l) => known.find((k) => k.toLowerCase() === l.toLowerCase()));
  const unknown = labels.filter((_, i) => named[i] === undefined);

  if (unknown.length > 0) {
    return act(`the repo has no label ${unknown.join(", ")}`, "use labels the repo has, or create them in the tracker first");
  }

  const again = `lth issue create --title ${quoted(title)} --body-file ${quoted(file)}${labels.map((l) => ` --label ${quoted(l)}`).join("")}${asked.map((a) => ` --assignee ${quoted(a)}`).join("")}${blockedBy.map((b) => ` --blocked-by ${quoted(b)}`).join("")}${parent === undefined ? "" : ` --parent ${quoted(parent)}`}`;
  const who = assignees.length > 0 ? { assignees: assignees.map((p) => p.label) } : {};
  const inText = tracker.textMentions ? mentionsInText(`${title}\n${text}`) : [];

  if (approve === undefined) {
    const review = secondReview(tracker, `${title}\n\n${text}`, cwd, ask);
    const warnings = [
      ...(warning ? [warning] : []),
      ...(review && !review.ran
        ? [`WARNING: the second review did not run (${review.reason}); nobody but the scanner checked this text.`]
        : []),
    ];

    return act(
      before
        ? `this exact issue was already created as ${before.id}: approving it answers with that issue and creates nothing`
        : review
          ? "preview: show this exact title, text, labels and assignees and the second review (its findings, or that it did not run) to the user, and create the issue only after their OK"
          : "preview: show this exact title, text, labels and assignees to the user and create the issue only after their OK",
      `after the user's OK: ${again} --approve ${hash}`,
      {
        tracker: tracker.name,
        repo,
        title,
        text,
        labels,
        ...who,
        ...links,
        // Known only once the issue exists: said before the OK, so the line is never a surprise.
        ...(blockedBy.length > 0
          ? {
              blockedByLines: `where ${tracker.name} has no dependencies API, a line "Blocked by #N" for each blocker is added at the end of the body`,
            }
          : {}),
        ...(inText.length > 0 ? { mentionedInText: inText } : {}),
        hash,
        ...(before ? { exists: before } : {}),
        ...(review ? { review } : {}),
        ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
      },
    );
  }

  if (approve !== hash) {
    return act(
      "the title, text, labels, assignees, blockers, parent, tracker or repo changed since its preview, so nothing was created",
      `preview it again: ${again}`,
      { tracker: tracker.name, repo, title, text, labels, ...who, ...links, hash },
    );
  }

  if (tracker.readOnly) throw new LthError(`${tracker.name} is read-only`, "create it through a tracker that can write");

  const asNamed = named.filter((l): l is string => l !== undefined);
  const made = tracker.createIssue({ title, body: text, labels: asNamed, ...(ids.length > 0 ? { assignees: ids } : {}) });
  const dropped = made.labels === undefined ? [] : asNamed.filter((l) => !made.labels!.includes(l));
  const notes = [
    ...(warning ? [warning] : []),
    ...(dropped.length > 0 ? [`created without the labels ${dropped.join(", ")}: the tracker dropped them (no right to label?)`] : []),
  ];
  // GitHub drops an assignee it does not accept (no push access) and still creates the issue.
  const assigned = made.assignees === undefined ? assignees : assignees.filter((p) => made.assignees!.includes(p.id));
  const unassigned = assignees.filter((p) => !assigned.includes(p));

  if (unassigned.length > 0)
    notes.push(
      `created without the assignees ${unassigned.map((p) => p.label).join(", ")}: the tracker dropped them (no right to assign?)`,
    );

  notes.push(...linkCreated(tracker, made.id, text, blockedBy, parent));

  const answer = {
    tracker: tracker.name,
    id: made.id,
    url: made.url,
    labels: made.labels ?? asNamed,
    ...(assignees.length > 0 ? { assignees: assigned.map((p) => p.label) } : {}),
    ...links,
    hash,
    created: true,
  };

  try {
    recordEvent(cwd, { event: "published", kind: "issue", tracker: tracker.name, hash, id: made.id, url: made.url });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);

    // Created is created: say so, and that approving it again would create it twice.
    notes.push(`created, but not recorded in the event log (${why}): approving it again would create a second issue`);
  }

  return done({ ...answer, ...(notes.length > 0 ? { warning: notes.join(" ") } : {}) });
}

/**
 * The blockers and parent of an issue just created, as the user approved them in its preview: a
 * blocker the tracker keeps only in the body becomes its line there. The issue exists already, so
 * what fails is said, never a failure.
 */
function linkCreated(tracker: Tracker, id: string, text: string, blockedBy: string[], parent: string | undefined): string[] {
  const notes: string[] = [];
  const inBody: string[] = [];

  for (const b of blockedBy) {
    try {
      if (tracker.block(id, b, false) === "body") inBody.push(b);
    } catch (e) {
      notes.push(
        `created, but not marked as blocked by ${b} (${e instanceof Error ? e.message : String(e)}): lth issue block ${quoted(id)} --by ${quoted(b)}`,
      );
    }
  }

  if (inBody.length > 0) {
    try {
      tracker.editIssue(id, { body: inBody.reduce((body, b) => withBlockedLine(body, b, false), text) });
    } catch (e) {
      notes.push(
        `created, but its Blocked by lines were not written (${e instanceof Error ? e.message : String(e)}): lth issue block ${quoted(id)}${inBody.map((b) => ` --by ${quoted(b)}`).join("")}`,
      );
    }
  }

  if (parent !== undefined) {
    try {
      tracker.setParent(id, parent);
    } catch (e) {
      notes.push(
        `created, but not made a child of ${parent} (${e instanceof Error ? e.message : String(e)}): lth issue parent ${quoted(id)} --to ${quoted(parent)}`,
      );
    }
  }

  return notes;
}
