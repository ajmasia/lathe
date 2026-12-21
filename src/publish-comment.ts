/** `lth comment`: a comment published through the scanner, the second review and the user's preview. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Tracker } from "./contract.ts";
import { recordEvent } from "./events.ts";
import { repoIdentity } from "./identity.ts";
import { repoStateDir } from "./paths.ts";
import { act, done, LthError, type Result } from "./output.ts";
import type { Ask } from "./subagent.ts";
import { RECOVER, hashOf, mentionsInText, quoted, readBody, resolvePeople, scan, secondReview } from "./publish.ts";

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

export const createdBefore = (repo: string, hash: string) => publishedBefore(repo, "issue", hash);
