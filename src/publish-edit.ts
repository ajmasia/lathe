/** `lth issue list`, `edit`, `label` and `assign`: reading the tracker's issues and changing one. */
import type { Tracker } from "./contract.ts";
import { recordEvent } from "./events.ts";
import { repoIdentity } from "./identity.ts";
import { act, done, LthError, type Result } from "./output.ts";
import type { Ask } from "./subagent.ts";
import { RECOVER, hashOf, mentionsInText, quoted, readBody, resolvePeople, scanParts, secondReview } from "./publish.ts";

/** `lth issue list`: one line per issue, reading only; a title by someone else is marked, never summarised (it is one line). */
export function listIssues(tracker: Tracker, state: string | undefined, labels: string[]): Result {
  const wanted = state ?? "open";

  if (wanted !== "open" && wanted !== "closed" && wanted !== "all")
    throw new LthError(`not a state: ${wanted}`, "use --state open, closed or all");

  // A filter by a label the repo does not have would answer an empty list as if it were true.
  const known = labels.length > 0 ? tracker.labels() : [];
  const named = labels.map((l) => known.find((k) => k.toLowerCase() === l.toLowerCase()));
  const unknown = labels.filter((_, i) => named[i] === undefined);

  if (unknown.length > 0) return act(`the repo has no label ${unknown.join(", ")}`, "filter by labels the repo has");

  const asNamed = named as string[];
  const viewer = tracker.viewer();
  const issues = tracker.listIssues({ state: wanted, labels: asNamed }).map((i) => ({ ...i, byOthers: i.author !== viewer }));

  return done({ tracker: tracker.name, state: wanted, labels: asNamed, issues });
}

/** A milestone the repo has, or `none` to clear it; anything else is refused, naming it. */
function milestoneOf(tracker: Tracker, milestone: string): string | null {
  if (milestone === "none") return null;

  if (!tracker.milestones().includes(milestone))
    throw new LthError(`the repo has no milestone ${milestone}`, "use a milestone the repo has, or none", 3);

  return milestone;
}

/**
 * `lth issue edit`: a new title or body goes through the scanner and a preview, as a comment does, and
 * is changed only with the approved hash; a milestone given with it is part of what is approved. A
 * milestone alone publishes no text and is set directly.
 */
export function editIssue(
  tracker: Tracker,
  id: string,
  change: { title?: string; file?: string; milestone?: string },
  approve: string | undefined,
  cwd: string,
  home: string,
  ask: Ask,
): Result {
  const { title, file, milestone } = change;

  if (title === undefined && file === undefined && milestone === undefined)
    throw new LthError("nothing to change", "give --title, --body-file or --milestone");

  const target = milestone === undefined ? undefined : milestoneOf(tracker, milestone);

  if (title === undefined && file === undefined) {
    if (approve !== undefined)
      throw new LthError(
        "--approve goes with a new title or body: a milestone alone has no text to approve",
        "drop --approve, or preview the text with --title or --body-file",
      );

    if (tracker.readOnly) throw new LthError(`${tracker.name} is read-only`, "change it through a tracker that can write");

    tracker.setMilestone(id, target!);

    return done({ tracker: tracker.name, issue: id, milestone: target });
  }

  const text = file === undefined ? undefined : readBody(file, "the issue's body");
  const { findings, warning } = scanParts(
    [...(title === undefined ? [] : [{ where: "the title", text: title }]), ...(text === undefined ? [] : [{ where: "the body", text }])],
    cwd,
    home,
  );

  if (findings.length > 0) return act(`This edit would publish ${findings.map((f) => `${f.kind} in ${f.where}`).join("; ")}`, RECOVER);

  const repo = repoIdentity(cwd).id;
  const hash = hashOf(tracker.name, repo, id, `edit\0${title ?? ""}\0${text ?? ""}\0${milestone ?? ""}`);
  const again = `lth issue edit ${quoted(id)}${title === undefined ? "" : ` --title ${quoted(title)}`}${file === undefined ? "" : ` --body-file ${quoted(file)}`}${milestone === undefined ? "" : ` --milestone ${quoted(milestone)}`}`;
  const preview = {
    tracker: tracker.name,
    repo,
    issue: id,
    ...(title === undefined ? {} : { title }),
    ...(text === undefined ? {} : { text }),
    ...(milestone === undefined ? {} : { milestone }),
    ...(() => {
      const inText = tracker.textMentions ? mentionsInText([title, text].filter((x) => x !== undefined).join("\n")) : [];

      return inText.length > 0 ? { mentionedInText: inText } : {};
    })(),
    hash,
  };

  if (approve === undefined) {
    const review = secondReview(tracker, [title, text].filter((x) => x !== undefined).join("\n\n"), cwd, ask);
    const warnings = [
      ...(warning ? [warning] : []),
      ...(review && !review.ran
        ? [`WARNING: the second review did not run (${review.reason}); nobody but the scanner checked this text.`]
        : []),
    ];

    return act(
      review
        ? "preview: show this exact change and the second review (its findings, or that it did not run) to the user, and make it only after their OK"
        : "preview: show this exact change to the user and make it only after their OK",
      `after the user's OK: ${again} --approve ${hash}`,
      { ...preview, ...(review ? { review } : {}), ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}) },
    );
  }

  if (approve !== hash)
    return act(
      "the change, issue, tracker or repo differs from its preview, so nothing was changed",
      `preview it again: ${again}`,
      preview,
    );

  if (tracker.readOnly) throw new LthError(`${tracker.name} is read-only`, "change it through a tracker that can write");

  const { url } = tracker.editIssue(id, { ...(title === undefined ? {} : { title }), ...(text === undefined ? {} : { body: text }) });

  // The text is already changed: a milestone that fails now is said, never a plain failure.
  let unset: string | undefined;

  if (milestone !== undefined) {
    try {
      tracker.setMilestone(id, target!);
    } catch (e) {
      unset = `the title or body changed, but the milestone was not set (${e instanceof Error ? e.message : String(e)}): set it with lth issue edit ${quoted(id)} --milestone ${quoted(milestone)}`;
    }
  }

  const note = (() => {
    try {
      recordEvent(cwd, {
        event: "published",
        kind: "edit",
        tracker: tracker.name,
        issue: id,
        hash,
        url,
        ...(unset ? { milestone: "not set" } : {}),
      });

      return undefined;
    } catch (e) {
      return `changed, but not recorded in the event log (${e instanceof Error ? e.message : String(e)})`;
    }
  })();
  const notes = [warning, unset, note].filter(Boolean).join(" ");

  return done({
    tracker: tracker.name,
    issue: id,
    url,
    hash,
    ...(milestone === undefined ? {} : { milestone: target }),
    ...(notes ? { warning: notes } : {}),
  });
}

/** `lth issue label`: labels publish no text, so they change directly; one the repo does not have stops it before any change. */
export function labelIssue(tracker: Tracker, id: string, add: string[], remove: string[]): Result {
  if (add.length === 0 && remove.length === 0) throw new LthError("no label to add or remove", "give --add <label> or --remove <label>");

  const both = add.filter((a) => remove.some((r) => r.toLowerCase() === a.toLowerCase()));

  if (both.length > 0) throw new LthError(`${both.join(", ")} is both added and removed`, "add it or remove it, not both");

  const known = tracker.labels();
  // Without case, as GitHub names labels; the change uses the repo's own name.
  const named = (l: string) => known.find((k) => k.toLowerCase() === l.toLowerCase());
  const unknown = [...add, ...remove].filter((l) => named(l) === undefined);

  if (unknown.length > 0)
    return act(`the repo has no label ${unknown.join(", ")}`, "use labels the repo has, or create them in the tracker first");

  if (tracker.readOnly) throw new LthError(`${tracker.name} is read-only`, "change it through a tracker that can write");

  const want = { add: add.map(named) as string[], remove: remove.map(named) as string[] };
  const after = tracker.changeLabels(id, want);
  // The tracker may refuse a change without failing (GitHub answers 404 to a token that may not triage).
  const missing = want.add.filter((l) => !after.includes(l));
  const kept = want.remove.filter((l) => after.includes(l));
  const notes = [
    ...(missing.length > 0 ? [`the issue does not have ${missing.join(", ")} after adding it`] : []),
    ...(kept.length > 0 ? [`the issue still has ${kept.join(", ")} after removing it`] : []),
  ];

  return done({
    tracker: tracker.name,
    issue: id,
    labels: after,
    ...(notes.length > 0 ? { warning: `${notes.join("; ")}: the tracker did not make that change (no right to label?)` } : {}),
  });
}

/**
 * `lth issue assign`: assignees publish no text, so they change directly, as labels do; someone who is
 * not among the members, or is more than one of them, stops it before any change.
 */
export function assignIssue(tracker: Tracker, id: string, add: string[], remove: string[]): Result {
  if (add.length === 0 && remove.length === 0)
    throw new LthError("nobody to assign or unassign", "give --add <person> or --remove <person>");

  const members = tracker.members();
  const adding = resolvePeople(tracker, add, members);
  const removing = resolvePeople(tracker, remove, members);
  const both = adding.filter((a) => removing.some((r) => r.id === a.id));

  if (both.length > 0)
    throw new LthError(`${both.map((b) => b.label).join(", ")} is both added and removed`, "add them or remove them, not both");

  if (tracker.readOnly) throw new LthError(`${tracker.name} is read-only`, "change it through a tracker that can write");

  const after = tracker.assign(id, { add: adding.map((p) => p.id), remove: removing.map((p) => p.id) });
  const label = (pid: string) => members.find((p) => p.id === pid)?.label ?? pid;
  // The tracker may drop someone without failing (GitHub, for a user it cannot assign).
  const missing = adding.filter((p) => !after.includes(p.id));
  const kept = removing.filter((p) => after.includes(p.id));
  const notes = [
    ...(missing.length > 0 ? [`${missing.map((p) => p.label).join(", ")} is not assigned after adding`] : []),
    ...(kept.length > 0 ? [`${kept.map((p) => p.label).join(", ")} is still assigned after removing`] : []),
  ];

  return done({
    tracker: tracker.name,
    issue: id,
    assignees: after.map(label),
    ...(notes.length > 0 ? { warning: `${notes.join("; ")}: the tracker did not make that change` } : {}),
  });
}
