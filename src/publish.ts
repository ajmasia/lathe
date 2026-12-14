import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Tracker } from "./contract.ts";
import { checkIssue } from "./contract.ts";
import { recordEvent } from "./events.ts";
import { repoIdentity } from "./identity.ts";
import { ownNames } from "./outbound.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { gitleaks, privateOf, scanChunk, type Finding } from "./scanner.ts";

/** What the user approves: this exact text, on this issue, of this tracker, for this repo. */
export const hashOf = (tracker: string, repo: string, issue: string, text: string): string =>
  createHash("sha256").update(`${tracker}\0${repo}\0${issue}\0${text}`, "utf8").digest("hex");

/** A value as one shell word. */
const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const RECOVER =
  "Recover: take it out of the text and preview again; if it is meant to be published, add the exact text as a line of ~/.config/lth/scanner/allow.";

/** The scanner on text that would be published (ADR 0003); gitleaks failing with nothing else found is a warning, not a stop. */
function scan(text: string, cwd: string, home: string): { findings: Finding[]; warning?: string } {
  const priv = privateOf(cwd, home, ownNames(cwd));
  const findings = scanChunk({ where: "the comment", line: 1, text }, priv);

  try {
    if (gitleaks(text)) findings.push({ kind: "a secret (gitleaks)", where: "the comment" });
  } catch (e) {
    if (findings.length > 0) return { findings };

    const why = e instanceof Error ? e.message : String(e);

    recordEvent(cwd, { event: "scanner-failed", error: why });

    return { findings, warning: `WARNING: the scanner failed (${why}); this text was checked by lathe's own patterns only.` };
  }

  return { findings };
}

function readBody(file: string): string {
  let text: string;

  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new LthError(
      `cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`,
      "write the comment to a file and pass it with --body-file",
    );
  }

  if (text.trim() === "") throw new LthError(`${file} is empty`, "write the comment to the file, then run lth again");

  return text;
}

/**
 * Publishes a comment in two steps (ADR 0003, piece 4). Without `approve`: the scanner, then the
 * exact text and its hash back, exit 3, nothing posted; the agent shows it to the user. With the
 * hash the user approved: posted only if the file still holds that exact text.
 */
export function publishComment(
  tracker: Tracker,
  issue: string,
  file: string,
  approve: string | undefined,
  cwd: string,
  home: string,
): Result {
  const text = readBody(file);
  const { findings, warning } = scan(text, cwd, home);

  if (findings.length > 0) {
    const list = findings.map((f) => `${f.kind} in ${f.where}`).join("; ");

    return act(`This comment would publish ${list}`, RECOVER);
  }

  const repo = repoIdentity(cwd).id;
  const hash = hashOf(tracker.name, repo, issue, text);
  const preview = { tracker: tracker.name, repo, issue, text, hash, ...(warning ? { warning } : {}) };

  if (approve === undefined) {
    return act(
      "preview: show this exact text to the user and post it only after their OK",
      `after the user's OK: lth comment ${quoted(issue)} --body-file ${quoted(file)} --approve ${hash}`,
      preview,
    );
  }

  if (approve !== hash) {
    return act(
      "the text, issue, tracker or repo changed since its preview, so it was not posted",
      `preview it again: lth comment ${quoted(issue)} --body-file ${quoted(file)}`,
      preview,
    );
  }

  if (tracker.readOnly) throw new LthError(`${tracker.name} is read-only`, "publish through a tracker that can write");

  const { url } = tracker.comment(issue, text);

  try {
    recordEvent(cwd, { event: "published", kind: "comment", tracker: tracker.name, issue, hash, url });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);

    // Posted is posted: a log that cannot be written must not make anyone post it again.
    return done({ tracker: tracker.name, issue, url, hash, warning: `posted, but not recorded in the event log (${why})` });
  }

  return done({ tracker: tracker.name, issue, url, hash });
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
      checks.push({ name, ok: false, detail: e instanceof Error ? e.message : String(e) });
    }
  };

  run("capabilities", () => (tracker.readOnly ? "read-only" : "can write"));
  run("viewer", () => `acts as ${tracker.viewer()}`);

  run("fetch an issue", () => `${checkIssue(tracker.fetchIssue(issue)).comments.length} comments, in the contract's shape`);

  if (checks[0]?.detail === "read-only") {
    try {
      tracker.comment(issue, "lth tools test: write probe of a read-only adapter");
      checks.push({ name: "writing fails", ok: false, detail: "the adapter says it is read-only but accepted a write" });
    } catch (e) {
      checks.push({ name: "writing fails", ok: true, detail: e instanceof Error ? e.message : String(e) });
    }
  }

  const data = { tracker: tracker.name, checks };

  return checks.every((c) => c.ok)
    ? done(data)
    : act(`${tracker.name} failed its test`, "fix the failed checks in the adapter, then run lth tools test again", data);
}
