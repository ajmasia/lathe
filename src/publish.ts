import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { recordEvent as recordRepoEvent } from "./config.ts";
import type { Person, Tracker } from "./contract.ts";
import { checkIssue } from "./contract.ts";
import { recordEvent } from "./events.ts";
import { repoIdentity } from "./identity.ts";
import type { MarkedIssue } from "./others.ts";
import { ownNames } from "./outbound.ts";
import { act, done, LthError, NotSupported, type Result } from "./output.ts";
import { gitleaks, privateOf, scanChunk, type Finding } from "./scanner.ts";
import { reviewText, screenIssue, type Review } from "./screen.ts";
import type { Ask } from "./subagent.ts";

/** What the user approves: this exact text, on this issue, of this tracker, for this repo. */
export const hashOf = (tracker: string, repo: string, issue: string, text: string): string =>
  createHash("sha256").update(`${tracker}\0${repo}\0${issue}\0${text}`, "utf8").digest("hex");

/** A value as one shell word. */
export const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export const RECOVER =
  "Recover: take it out of the text and preview again; if it is meant to be published, add the exact text as a line of ~/.config/lathe/scanner/allow.";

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

/** The bytes as UTF-16 text when they are that, by their mark or by a NUL beside nearly every letter; undefined otherwise. */
function utf16(bytes: Buffer): string | undefined {
  const pairs = Math.min(bytes.length >> 1, 2000);
  let even = 0;
  let odd = 0;

  for (let i = 0; i < pairs; i++) {
    if (bytes[2 * i] === 0) even++;

    if (bytes[2 * i + 1] === 0) odd++;
  }

  const little = (bytes[0] === 0xff && bytes[1] === 0xfe) || (pairs > 1 && odd > 0.6 * pairs && even < 0.1 * pairs);
  const big = (bytes[0] === 0xfe && bytes[1] === 0xff) || (pairs > 1 && even > 0.6 * pairs && odd < 0.1 * pairs);

  if (!little && !big) return undefined;

  const whole = Buffer.from(bytes.subarray(0, bytes.length - (bytes.length % 2)));

  return (little ? whole : whole.swap16()).toString("utf16le");
}

/**
 * A file as text, or undefined for an image and the like, which nobody could read as text. One with a byte in no encoding
 * is still text, and a note always is.
 */
export function asText(file: string, bytes: Buffer): string | undefined {
  const text = utf16(bytes) ?? bytes.toString("utf8");

  if (!text.includes("\0")) return text;

  // The NULs go, as one between two letters would hide a word from the scanner.
  return /\.(md|ya?ml|txt|json|csv|html?)$/i.test(file) ? text.replaceAll("\0", "") : undefined;
}

/** How much text one run of gitleaks reads: it has 3 seconds, and a whole wiki may take longer. */
const BATCH = 1_000_000;

/**
 * The scanner on files that go in a repo together, each named by its path. gitleaks reads them in batches, and one by one
 * only those of a batch where it finds something, to say where. What is no text only has its path read.
 */
export function scanFiles(files: Map<string, Buffer>, cwd: string, home: string): { findings: Finding[]; warning?: string } {
  const parts = [...files].map(([where, bytes]) => {
    // A file begun in UTF-16 and gone on with in 8 bits is both: each reading shows what the other hides.
    const plain = utf16(bytes) === undefined ? "" : `\n${bytes.toString("utf8").replaceAll("\0", "")}`;

    return { where, text: `${where}\n${asText(where, bytes) ?? ""}${plain}` };
  });
  const priv = privateOf(cwd, home, ownNames(cwd));
  const findings = parts.flatMap(({ where, text }) => scanChunk({ where, line: 0, text }, priv));
  const batches: (typeof parts)[] = [];
  let size = Infinity;

  for (const part of parts) {
    if (size + part.text.length > BATCH) {
      batches.push([]);
      size = 0;
    }

    batches.at(-1)!.push(part);
    size += part.text.length;
  }

  try {
    for (const batch of batches) {
      if (!gitleaks(batch.map(({ text }) => text).join("\n\n"))) continue;

      // Found already: a run that fails while looking for where never drops it.
      const found = { kind: "a secret (gitleaks)", where: `one of ${batch.length} files, from ${batch[0]!.where}` };

      findings.push(found);

      const hits = batch.filter(({ text }) => gitleaks(text)).map(({ where }) => where);

      if (hits.length > 0) findings.splice(findings.indexOf(found), 1, ...hits.map((where) => ({ ...found, where })));
    }
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);

    recordEvent(cwd, { event: "scanner-failed", error: why });

    return { findings, warning: `WARNING: the scanner failed (${why}); these files were checked by lathe's own patterns only.` };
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
