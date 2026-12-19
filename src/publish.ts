import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { recordEvent as recordRepoEvent } from "./config.ts";
import type { Person, Tracker } from "./contract.ts";
import { checkIssue } from "./contract.ts";
import { recordEvent } from "./events.ts";
import { repoIdentity } from "./identity.ts";
import type { MarkedIssue } from "./others.ts";
import { ownNames } from "./outbound.ts";
import { repoStateDir } from "./paths.ts";
import { act, done, LthError, NotSupported, type Result } from "./output.ts";
import { withBlockedLine } from "./relations.ts";
import { gitleaks, privateOf, scanChunk, type Finding } from "./scanner.ts";
import { reviewText, screenIssue, type Review } from "./screen.ts";
import type { Ask } from "./subagent.ts";

/** What the user approves: this exact text, on this issue, of this tracker, for this repo. */
export const hashOf = (tracker: string, repo: string, issue: string, text: string): string =>
  createHash("sha256").update(`${tracker}\0${repo}\0${issue}\0${text}`, "utf8").digest("hex");

/** A value as one shell word. */
export const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export const RECOVER =
  "Recover: take it out of the text and preview again; if it is meant to be published, add the exact text as a line of ~/.config/lth/scanner/allow.";

/** The scanner on text that would be published (ADR 0003); gitleaks failing with nothing else found is a warning, not a stop. */
export function scan(text: string, cwd: string, home: string, where = "the comment"): { findings: Finding[]; warning?: string } {
  const priv = privateOf(cwd, home, ownNames(cwd));
  const findings = scanChunk({ where, line: 1, text }, priv);

  try {
    if (gitleaks(text)) findings.push({ kind: "a secret (gitleaks)", where });
  } catch (e) {
    if (findings.length > 0) return { findings };

    const why = e instanceof Error ? e.message : String(e);

    recordEvent(cwd, { event: "scanner-failed", error: why });

    return { findings, warning: `WARNING: the scanner failed (${why}); this text was checked by lathe's own patterns only.` };
  }

  return { findings };
}

/**
 * The scanner on several parts that leave together (an issue's title and body): lathe's patterns name
 * the part, gitleaks runs once on all of them, so a failure warns once and is logged once.
 */
export function scanParts(parts: { where: string; text: string }[], cwd: string, home: string): { findings: Finding[]; warning?: string } {
  const priv = privateOf(cwd, home, ownNames(cwd));
  const findings = parts.flatMap(({ where, text }) => scanChunk({ where, line: 1, text }, priv));

  try {
    const hit = parts.find(({ text }) => gitleaks(text));

    if (hit) findings.push({ kind: "a secret (gitleaks)", where: hit.where });
  } catch (e) {
    if (findings.length > 0) return { findings };

    const why = e instanceof Error ? e.message : String(e);

    recordEvent(cwd, { event: "scanner-failed", error: why });

    return { findings, warning: `WARNING: the scanner failed (${why}); this text was checked by lathe's own patterns only.` };
  }

  return { findings };
}

export function readBody(file: string, what = "the comment"): string {
  let text: string;

  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new LthError(
      `cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`,
      `write ${what} to a file and pass it with --body-file`,
    );
  }

  if (text.trim() === "") throw new LthError(`${file} is empty`, `write ${what} to the file, then run lth again`);

  return text;
}

/**
 * The second review (ADR 0003, piece 3) for a destination other people read: a public repo, or one
 * whose audience lathe cannot tell. A private repo of the user's own tracker needs none.
 */
export function secondReview(tracker: Pick<Tracker, "name" | "visibility">, text: string, cwd: string, ask: Ask): Review | undefined {
  const audience = tracker.visibility();

  if (audience === "private") return undefined;

  const review = reviewText(text, audience === "public" ? `a public repo on ${tracker.name}` : `${tracker.name}, readers unknown`, ask);

  if (!review.ran) {
    try {
      recordEvent(cwd, { event: "review-failed", tracker: tracker.name, error: review.reason });
    } catch (e) {
      // The preview must still say the review did not run.
      return {
        ...review,
        reason: `${review.reason}; not recorded in the event log either (${e instanceof Error ? e.message : String(e)})`,
      };
    }
  }

  return review;
}

/**
 * `lth issue <id>`: the issue with what others wrote only as the security subagent's summary, its
 * instructions flagged; a subagent that failed is logged in the repo's event log.
 */
export function screenedIssue(marked: MarkedIssue, cwd: string, ask: Ask): Result {
  const { issue, failed } = screenIssue(marked, ask);

  if (failed) {
    try {
      recordRepoEvent(repoIdentity(cwd).id, { command: "issue", event: "screen-failed", error: failed });
    } catch (e) {
      // The warning about the subagent matters more than the log: it still reaches the agent.
      issue.warning += `; it could not be recorded either (${e instanceof Error ? e.message : String(e)})`;
    }
  }

  return done(issue);
}

/**
 * The people asked for, among the tracker's members: by id, name, email or how lathe names them, without
 * case; `me` is the user. One that matches nobody, or more than one person, stops it, naming it, before
 * anything is published or changed.
 */
export function resolvePeople(tracker: Tracker, asked: string[], members?: Person[]): Person[] {
  if (asked.length === 0) return [];

  members ??= tracker.members();

  const found: Person[] = [];

  for (const raw of asked) {
    const q = raw.trim().replace(/^@/, "").trim().toLowerCase();

    // An empty name would match everyone without an email.
    if (q === "") throw new LthError(`${JSON.stringify(raw)} names nobody`, "name someone by name, email or id", 3);

    const viewer = q === "me" ? tracker.viewer().toLowerCase() : undefined;
    const hits = members.filter((m) =>
      viewer !== undefined
        ? m.label.toLowerCase() === viewer || m.id.toLowerCase() === viewer
        : [m.id, m.name, m.label, m.email ?? ""].some((v) => v.toLowerCase() === q),
    );

    if (hits.length === 0)
      throw new LthError(
        q === "me" ? "you are not among the people who can be mentioned or assigned here" : `nobody here is ${raw}`,
        "name someone among the repo's members, by name, email or id",
        3,
      );

    if (hits.length > 1)
      throw new LthError(`${raw} is more than one person: ${hits.map((h) => h.label).join(", ")}`, "name them by email or id", 3);

    if (!found.some((f) => f.id === hits[0]!.id)) found.push(hits[0]!);
  }

  return found;
}

/**
 * Every `@login` in the text, which a tracker that reads mentions in text would notify. It lists too many
 * rather than too few: only an email's `@` (after a letter or digit) is left out, code and emphasis are not.
 */
export function mentionsInText(text: string): string[] {
  const all = [...text.matchAll(/(?<![A-Za-z0-9])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9_.-]+)?)/g)].map((m) => `@${m[1]}`);

  return [...new Set(all)];
}

/**
 * Publishes a comment in two steps (ADR 0003, piece 4). Without `approve`: the scanner, the second
 * review where the destination needs one, then the exact text, the review and its hash back, exit 3,
 * nothing posted; the agent shows them to the user. With the hash the user approved: posted only if
 * the file still holds that exact text.
 */
export function publishComment(
  tracker: Tracker,
  issue: string,
  file: string,
  approve: string | undefined,
  cwd: string,
  home: string,
  ask: Ask,
  mention: string[] = [],
): Result {
  const text = readBody(file);
  const { findings, warning } = scan(text, cwd, home);

  if (findings.length > 0) {
    const list = findings.map((f) => `${f.kind} in ${f.where}`).join("; ");

    return act(`This comment would publish ${list}`, RECOVER);
  }

  // Only the people the user names are mentioned; an `@` in the text stays text where the tracker allows.
  const people = resolvePeople(tracker, mention);
  const ids = people.map((p) => p.id);
  const repo = repoIdentity(cwd).id;
  // Text and people as parts of one JSON value, always: a text that spelled the parts would otherwise be approved for them.
  const hash = hashOf(tracker.name, repo, issue, JSON.stringify({ text, mentions: ids }));
  const flags = mention.map((m) => ` --mention ${quoted(m)}`).join("");
  const inText = tracker.textMentions ? mentionsInText(text) : [];
  const notice = {
    ...(people.length > 0 ? { notifies: people.map((p) => p.label) } : {}),
    ...(inText.length > 0 ? { mentionedInText: inText } : {}),
  };

  if (approve === undefined) {
    const review = secondReview(tracker, text, cwd, ask);
    const warnings = [
      ...(warning ? [warning] : []),
      ...(review && !review.ran
        ? [`WARNING: the second review did not run (${review.reason}); nobody but the scanner checked this text.`]
        : []),
    ];
    const preview = {
      tracker: tracker.name,
      repo,
      issue,
      text,
      ...notice,
      hash,
      ...(review ? { review } : {}),
      ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
    };

    return act(
      `${
        review
          ? "preview: show this exact text and the second review (its findings, or that it did not run) to the user"
          : "preview: show this exact text to the user"
      }${Object.keys(notice).length > 0 ? ", and who it notifies," : ""} and post it only after their OK`,
      `after the user's OK: lth comment ${quoted(issue)} --body-file ${quoted(file)}${flags} --approve ${hash}`,
      preview,
    );
  }

  const preview = { tracker: tracker.name, repo, issue, text, ...notice, hash, ...(warning ? { warning } : {}) };

  if (approve !== hash) {
    return act(
      "the text, the people mentioned, the issue, tracker or repo changed since its preview, so it was not posted",
      `preview it again: lth comment ${quoted(issue)} --body-file ${quoted(file)}${flags}`,
      preview,
    );
  }

  if (tracker.readOnly) throw new LthError(`${tracker.name} is read-only`, "publish through a tracker that can write");

  const { url } = ids.length > 0 ? tracker.comment(issue, text, ids) : tracker.comment(issue, text);

  try {
    recordEvent(cwd, { event: "published", kind: "comment", tracker: tracker.name, issue, hash, url });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);

    // Posted is posted: a log that cannot be written must not make anyone post it again.
    return done({ tracker: tracker.name, issue, url, hash, warning: `posted, but not recorded in the event log (${why})` });
  }

  return done({ tracker: tracker.name, issue, url, hash });
}

/** What an approved hash already published in this repo (since `since`), from its event log, so approving it twice publishes once. */
export function publishedBefore(
  repo: string,
  kind: "comment" | "issue",
  hash: string,
  since?: string,
): { id: string; url: string } | undefined {
  const file = join(repoStateDir(repo), "events.jsonl");

  if (!existsSync(file)) return undefined;

  for (const line of readFileSync(file, "utf8").split("\n")) {
    try {
      const e = JSON.parse(line) as Record<string, unknown>;

      if (e.event === "published" && e.kind === kind && e.hash === hash && (since === undefined || String(e.at) >= since))
        return { id: String(e.id ?? e.issue), url: String(e.url) };
    } catch {
      // A line cut short by a crash is not a publication.
    }
  }

  return undefined;
}

const createdBefore = (repo: string, hash: string) => publishedBefore(repo, "issue", hash);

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

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * `lth tools test`: proves an adapter answers the contract, by reading only. A read-only adapter must
 * also refuse a write; one that can write is never written to here.
 */
export function testAdapter(tracker: Tracker, issue: string | undefined): Result {
  if (issue === undefined) throw new LthError("lth tools test needs an issue to read", "pass one the adapter can see: --issue <id>");

  const checks: Check[] = [];

  const run = (name: string, fn: () => string) => {
    try {
      checks.push({ name, ok: true, detail: fn() });
    } catch (e) {
      // An operation the adapter says it does not offer yet is its answer, not a failure.
      checks.push({ name, ok: e instanceof NotSupported, detail: e instanceof Error ? e.message : String(e) });
    }
  };

  run("capabilities", () => (tracker.readOnly ? "read-only" : "can write"));
  run("viewer", () => `acts as ${tracker.viewer()}`);

  run("fetch an issue", () => `${checkIssue(tracker.fetchIssue(issue)).comments.length} comments, in the contract's shape`);
  run("list labels", () => `${tracker.labels().length} labels`);
  run("list issues", () => `${tracker.listIssues({ state: "open", labels: [] }).length} open issues, in the contract's shape`);
  run("list milestones", () => `${tracker.milestones().length} milestones`);
  run("list members", () => `${tracker.members().length} people who can be mentioned or assigned`);

  if (checks[0]?.detail === "read-only") {
    try {
      tracker.comment(issue, "lth tools test: write probe of a read-only adapter");
      checks.push({ name: "writing fails", ok: false, detail: "the adapter says it is read-only but accepted a write" });
    } catch (e) {
      checks.push({ name: "writing fails", ok: true, detail: e instanceof Error ? e.message : String(e) });
    }

    try {
      tracker.createIssue({ title: "lth tools test: write probe of a read-only adapter", body: "probe", labels: [] });
      checks.push({ name: "creating fails", ok: false, detail: "the adapter says it is read-only but created an issue" });
    } catch (e) {
      checks.push({ name: "creating fails", ok: true, detail: e instanceof Error ? e.message : String(e) });
    }

    const refuses = (name: string, what: string, write: () => unknown) => {
      try {
        write();
        checks.push({ name, ok: false, detail: `the adapter says it is read-only but accepted ${what}` });
      } catch (e) {
        checks.push({ name, ok: true, detail: e instanceof Error ? e.message : String(e) });
      }
    };

    // Probes that change nothing if the adapter wrongly accepts them: the issue's own title, no label.
    // A milestone has no such probe (the issue's own is not in the contract), so it is not probed.
    refuses("editing fails", "an edit", () => tracker.editIssue(issue, { title: tracker.fetchIssue(issue).title }));
    refuses("labelling fails", "a label change", () => tracker.changeLabels(issue, { add: [], remove: [] }));
    refuses("assigning fails", "an assignment", () => tracker.assign(issue, { add: [], remove: [] }));
  }

  // An adapter's own checks, such as ClickUp's statuses against the repo's map.
  const own = (tracker as { selfCheck?: () => Check[] }).selfCheck;

  if (own) {
    try {
      checks.push(...own.call(tracker));
    } catch (e) {
      checks.push({ name: "the adapter's own checks", ok: false, detail: e instanceof Error ? e.message : String(e) });
    }
  }

  const data = { tracker: tracker.name, checks };

  return checks.every((c) => c.ok)
    ? done(data)
    : act(`${tracker.name} failed its test`, "fix the failed checks in the adapter, then run lth tools test again", data);
}
