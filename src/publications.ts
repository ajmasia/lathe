/**
 * What a task's session wants published (#119): inside a task's worktree, `lth comment` and
 * `lth issue create` run the scanner and the preview as anywhere else, and leave the publication
 * pending in the task's folder instead of handing the hash back. The orchestrating session shows it
 * to the user and publishes it, or turns it down, with `lth work publish` (ADR 0017, ADR 0018).
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tracker } from "./contract.ts";
import { repoIdentity } from "./identity.ts";
import { act, LthError, type Result } from "./output.ts";
import { publishComment } from "./publish-comment.ts";
import { publishIssue } from "./publish-issue.ts";
import { refuseInTaskSession, taskSessionOf } from "./sessions.ts";
import type { Ask } from "./subagent.ts";
import { appendEvent, taskDir } from "./task.ts";

/** A publication a task's session left for the orchestrating session, with what the user is shown. */
export interface Publication {
  n: number;
  at: string;
  kind: "comment" | "issue";
  /** The exact text, and with an issue its title and labels: what the user approves. */
  text: string;
  hash: string;
  /** A comment: the issue it goes on, and the people it notifies as the session named them. */
  issue?: string;
  mentions?: string[];
  /** An issue: its title, labels and assignees as the session named them. */
  title?: string;
  labels?: string[];
  assignees?: string[];
  /** An issue: the issues blocking it and its parent, as the session named them. */
  blockedBy?: string[];
  parent?: string;
  /** What the preview said beside the text: who it notifies, the second review, a warning. */
  preview: Record<string, unknown>;
  status: "pending" | "published" | "refused";
  url?: string;
  reason?: string;
}

const folder = (dir: string) => join(dir, "publications");

/** A publication's own number as a file name: never anything a stored value could turn into a path. */
const named = (n: number) => {
  if (!Number.isSafeInteger(n) || n < 1) throw new LthError(`${String(n)} is not a publication's number`, "only lth names them");

  return String(n);
};

const fileOf = (dir: string, n: number) => join(folder(dir), `${named(n)}.json`);

/**
 * A publication as lth wrote it, or nothing: its file names its number, and what it holds has the
 * shape lth gives it, whatever the task's session may have written there.
 */
function parse(dir: string, n: number): Publication | undefined {
  try {
    const p = JSON.parse(readFileSync(fileOf(dir, n), "utf8")) as Publication;
    const strings = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === "string"));
    const sound =
      p.n === n &&
      (p.kind === "comment" ? typeof p.issue === "string" : p.kind === "issue" && typeof p.title === "string") &&
      typeof p.text === "string" &&
      typeof p.hash === "string" &&
      ["pending", "published", "refused"].includes(p.status) &&
      strings(p.mentions) &&
      strings(p.labels) &&
      strings(p.assignees) &&
      strings(p.blockedBy) &&
      (p.parent === undefined || typeof p.parent === "string");

    return sound ? p : undefined;
  } catch {
    return undefined;
  }
}

/** Every publication of the task as lth wrote it, in order. */
export function publications(dir: string): Publication[] {
  if (!existsSync(folder(dir))) return [];

  return readdirSync(folder(dir))
    .flatMap((name) => {
      const m = /^([1-9]\d*)\.json$/.exec(name);
      const p = m ? parse(dir, Number(m[1])) : undefined;

      return p ? [p] : [];
    })
    .sort((a, b) => a.n - b.n);
}

/** The publication numbered `n`: nothing when there is none, refused when its file is not as lth wrote it. */
export function readPublication(dir: string, n: string): Publication | undefined {
  if (!/^[1-9]\d*$/.test(n) || !Number.isSafeInteger(Number(n)) || !existsSync(fileOf(dir, Number(n)))) return undefined;

  const p = parse(dir, Number(n));

  if (!p)
    throw new LthError(
      `publication ${n} is not as lth wrote it`,
      "it can be neither published nor turned down: tell the user, and send its session what happened with lth work send",
      3,
    );

  return p;
}

/**
 * Writes a publication's record: into a new file, then renamed over its place, so a link the task's
 * session left there is replaced, never written through; a linked folder is refused.
 */
export function writePublication(dir: string, p: Publication): void {
  mkdirSync(folder(dir), { recursive: true, mode: 0o700 });

  if (lstatSync(folder(dir)).isSymbolicLink())
    throw new LthError(`${folder(dir)} is a link, not lth's folder`, "remove it; its session asks again", 3);

  const fresh = `${fileOf(dir, p.n)}.${process.pid}.tmp`;

  rmSync(fresh, { force: true });
  writeFileSync(fresh, JSON.stringify(p, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(fresh, fileOf(dir, p.n));
}

type Request =
  | { kind: "comment"; issue: string; mentions: string[] }
  | { kind: "issue"; title: string; labels: string[]; assignees: string[]; blockedBy: string[]; parent?: string };

/**
 * A preview made in a task's session becomes a pending publication: stored with its exact text and
 * hash, once per hash, and the session is told to hand over. A preview that stopped (a finding, an
 * unknown label) is answered as it is: nothing is left pending.
 */
function hold(cwd: string, issue: string, request: Request, preview: Result): Result {
  const data = (preview.data ?? {}) as Record<string, unknown>;

  if (preview.code !== 3 || typeof data.hash !== "string" || typeof data.text !== "string") return preview;

  const dir = taskDir(repoIdentity(cwd).id, issue);
  const all = publications(dir);
  const same = all.find((p) => p.hash === data.hash && p.status === "pending");
  // Beside the text: what else the preview said, without what the publication already names.
  const said = ["text", "hash", "tracker", "repo", "issue", "title", "labels", "blockedBy", "parent"];
  const rest = Object.fromEntries(Object.entries(data).filter(([key]) => !said.includes(key)));
  const p: Publication = same ?? {
    n: (all.at(-1)?.n ?? 0) + 1,
    at: new Date().toISOString(),
    kind: request.kind,
    text: data.text,
    hash: data.hash,
    ...(request.kind === "comment"
      ? { issue: request.issue, mentions: request.mentions }
      : {
          title: request.title,
          labels: request.labels,
          assignees: request.assignees,
          ...(request.blockedBy.length > 0 ? { blockedBy: request.blockedBy } : {}),
          ...(request.parent === undefined ? {} : { parent: request.parent }),
        }),
    preview: rest,
    status: "pending",
  };

  if (!same) {
    writePublication(dir, p);
    appendEvent(dir, { event: "publication-pending", n: p.n, kind: p.kind, hash: p.hash });
  }

  return act(
    `left pending as publication ${p.n} of task ${issue}: the orchestrating session shows its exact text to the user and publishes it after their OK`,
    `hand over: end your turn, or wait for the result with lth work wait ${issue}`,
    { publication: p.n, kind: p.kind },
  );
}

/** Refuses an approval inside a task's worktree; elsewhere nothing. Answers the task's issue when in one. */
function sessionFor(cwd: string, approve: string | undefined, what: string): string | undefined {
  if (approve !== undefined) refuseInTaskSession(cwd, what);

  return taskSessionOf(cwd);
}

/** `lth comment`: published after the user's OK, or left pending for it inside a task's worktree. */
export function commentFrom(
  tracker: Tracker,
  cwd: string,
  home: string,
  ask: Ask,
  opts: { issue: string; file: string; mentions: string[]; approve?: string },
): Result {
  const session = sessionFor(cwd, opts.approve, "lth comment --approve");
  const r = publishComment(tracker, opts.issue, opts.file, opts.approve, cwd, home, ask, opts.mentions);

  return session === undefined ? r : hold(cwd, session, { kind: "comment", issue: opts.issue, mentions: opts.mentions }, r);
}

/** `lth issue create`: created after the user's OK, or left pending for it inside a task's worktree. */
export function issueCreateFrom(
  tracker: Tracker,
  cwd: string,
  home: string,
  ask: Ask,
  opts: { title: string; file: string; labels: string[]; assignees: string[]; blockedBy?: string[]; parent?: string; approve?: string },
): Result {
  const session = sessionFor(cwd, opts.approve, "lth issue create --approve");
  const { blockedBy = [], parent } = opts;
  const r = publishIssue(
    tracker,
    { title: opts.title, file: opts.file, labels: opts.labels, assignees: opts.assignees, blockedBy, parent },
    opts.approve,
    cwd,
    home,
    ask,
  );

  return session === undefined
    ? r
    : hold(cwd, session, { kind: "issue", title: opts.title, labels: opts.labels, assignees: opts.assignees, blockedBy, parent }, r);
}

/** A publication of the task by its number, or a refusal naming the ones it has. */
export function publicationOf(dir: string, issue: string, n: string): Publication {
  const p = readPublication(dir, n);

  if (!p) {
    const known = publications(dir).map((x) => x.n);

    throw new LthError(
      `task ${issue} has no publication ${n}`,
      known.length > 0 ? `its publications: ${known.join(", ")}` : "its session has left none",
      3,
    );
  }

  return p;
}
