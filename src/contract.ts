/**
 * The tracker and forge contract (ADR 0005). lathe's own adapters implement it in-process; an
 * external one is an executable that speaks the same operations as JSON over stdin and stdout.
 */

/** A comment as an adapter returns it. */
export interface RawComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
}

/** An issue as an adapter returns it, with every comment (all pages). */
export interface RawIssue {
  id: string;
  title: string;
  url: string;
  state: "open" | "closed";
  author: string;
  body: string;
  labels: string[];
  comments: RawComment[];
}

/**
 * How an issue stands among the others of the same repo: the issues that block it, each open or
 * closed, its parent and its children. An issue elsewhere is left out: a bare id would name one here.
 */
export interface Relations {
  blockers: { id: string; state: "open" | "closed" }[];
  parent: string | null;
  children: string[];
}

/** Someone who can be mentioned in, or assigned to, an issue. */
export interface Person {
  /** What the tracker knows them by: a GitHub login, a ClickUp user id. */
  id: string;
  /** Their name as they show it. */
  name: string;
  email?: string;
  /** How lathe names them, as it names authors: `viewer()` is the user's own. */
  label: string;
}

export interface Tracker {
  name: string;
  /** A read-only adapter refuses every write. */
  readOnly: boolean;
  /** Whether an `@login` written in the text notifies that person (GitHub) or is only text (ClickUp). */
  textMentions: boolean;
  /** The login the adapter acts as: text by anyone else is marked as by others. */
  viewer(): string;
  fetchIssue(id: string): RawIssue;
  /**
   * Posts a comment exactly as given; lathe calls it only after the scanner and the preview. `mentions`
   * are ids of `members()` to notify, as the tracker mentions people.
   */
  comment(id: string, body: string, mentions?: string[]): { url: string };
  /** Who can read what it publishes; `unknown` when it cannot tell, which lathe treats as public. */
  visibility(): Visibility;
  /** Moves the issue to a workflow status (`in-progress`), replacing the status it had; an empty status only clears it. */
  setStatus(id: string, status: string): void;
  /** Closes the issue as done; says whether it was open or already closed. */
  closeIssue(id: string): "closed" | "already";
  /** The labels the repo has (ClickUp: the space's tags), so an unknown one is refused before anything is published. */
  labels(): string[];
  /** Creates a label in the repo (ClickUp: a tag in the space); lathe asks only for one `labels()` lacks. */
  createLabel(name: string): void;
  /**
   * Creates an issue exactly as given; lathe calls it only after the scanner and the preview. `labels`
   * and `assignees` (ids) are the ones the issue got, when the tracker says: it may drop some without failing.
   */
  createIssue(issue: { title: string; body: string; labels: string[]; assignees?: string[] }): {
    id: string;
    url: string;
    labels?: string[];
    assignees?: string[];
  };
  /** The issues in a state, with every label given, newest first; pull requests are not issues. */
  listIssues(filter: { state: "open" | "closed" | "all"; labels: string[] }): IssueLine[];
  /** Changes the title or the body exactly as given; lathe calls it only after the scanner and the preview. */
  editIssue(id: string, change: { title?: string; body?: string }): { url: string };
  /** Adds and removes labels; answers the labels the issue has after. */
  changeLabels(id: string, change: { add: string[]; remove: string[] }): string[];
  /** Who can be mentioned or assigned: GitHub's assignable users, the members of ClickUp's list. */
  members(): Person[];
  /**
   * Whether someone, by the name `fetchIssue` gives an author, can write to the repo; undefined when the tracker cannot
   * tell, which lathe says to the user before they accept that author's text (ADR 0047).
   */
  canWrite(author: string): boolean | undefined;
  /** Adds and removes assignees by `members()` id; answers the ids assigned after. */
  assign(id: string, change: { add: string[]; remove: string[] }): string[];
  /** The repo's milestones by title, open or closed. */
  milestones(): string[];
  /** Sets the issue's milestone by title, or clears it with null. */
  setMilestone(id: string, milestone: string | null): void;
  /** The issue's blockers with their state, its parent and its children. */
  relations(id: string): Relations;
  /**
   * Records that `blocker` blocks the issue, or with `remove` takes it away; nothing changes when it
   * already stands so. `body` when the tracker records it only as a `Blocked by #N` line in the body
   * (GitHub without its dependencies API): it changed nothing, and lathe writes the line, through the preview.
   */
  block(id: string, blocker: string, remove: boolean): "recorded" | "body";
  /** Makes the issue a child of `parent`, replacing the one it had, or with null leaves it with none. */
  setParent(id: string, parent: string | null): void;
}

/** One issue in a list: no body and no comments. */
export interface IssueLine {
  id: string;
  title: string;
  state: "open" | "closed";
  author: string;
  labels: string[];
}

export type Visibility = "public" | "private" | "unknown";

/** A pull request as an adapter returns it. */
export interface PullRequest {
  number: string;
  url: string;
  state: "open" | "closed" | "merged";
  head: string;
  base: string;
  /** The commit the pull request's head points at. */
  headSha: string;
  /** Whether it is a draft, when the forge says so. */
  draft?: boolean;
}

/** A merged pull request's files and the people who reviewed it, its author and bots left out. */
export interface ReviewedPull {
  number: string;
  files: string[];
  reviewers: string[];
}

/** One check on a commit, as the forge reports it. */
export interface CheckRun {
  name: string;
  state: "success" | "failure" | "pending" | "skipped";
  url?: string;
  /** When it settled, as an ISO time, when the forge says so. */
  completedAt?: string;
}

/**
 * Images to upload with a pull request: files of `dir`, which its description names by file name
 * (`![what it shows](settings.png)`), where the forge puts each one's own address.
 */
export interface Attachments {
  dir: string;
  files: string[];
}

export interface Forge {
  name: string;
  readOnly: boolean;
  viewer(): string;
  visibility(): Visibility;
  /** The newest pull request from `head`, open or not, or undefined when there is none. */
  pullRequest(head: string): PullRequest | undefined;
  /**
   * The title and description that pull request has now, or undefined when the forge does not give them. Apart
   * from `pullRequest`, whose answer lathe prints: others can write in a description.
   */
  pullRequestText(head: string): { title: string; body: string } | undefined;
  /**
   * Opens a pull request exactly as given, assigned to `assignee`; lathe calls it only after the scanner
   * and the preview. `assigned` is false when the pull request opened but could not be assigned, and
   * `uploadProblem` is what the forge said when it opened without every attachment.
   */
  createPullRequest(pr: {
    title: string;
    body: string;
    head: string;
    base: string;
    draft: boolean;
    assignee: string;
    attachments?: Attachments;
  }): {
    number: string;
    url: string;
    assigned: boolean;
    uploadProblem?: string;
  };
  /** Changes an open pull request's title and description exactly as given; lathe calls it only after the scanner and the preview. */
  editPullRequest(number: string, text: { title: string; body: string; attachments?: Attachments }): { uploadProblem?: string };
  /** Why the forge takes no attachments, and what to do then; undefined when it takes them. Asked before anything is published. */
  noAttachments(): { problem: string; hint: string } | undefined;
  /**
   * A Markdown text as the forge shows it in a pull request, as HTML: nothing is published. Undefined when the forge has
   * no API for it; throws when it has one that failed. lathe calls it only with a text that passed the scanner.
   */
  renderMarkdown(text: string): string | undefined;
  /** Every check reported on a commit. */
  checks(sha: string): CheckRun[];
  /** The checks the base branch requires, or undefined when the forge does not say (no protection, or no right to read it). */
  requiredChecks(base: string): string[] | undefined;
  /** The base branch's last commit and how many of its commits `head` lacks, or undefined when the forge cannot say. */
  compare(base: string, head: string): { baseSha: string; behindBy: number } | undefined;
  /**
   * The files a pull request from `head` into `base` changes, as the forge has them (from where `head` left
   * `base`), a rename by both its names; undefined when the forge cannot say. The pull request's gate takes
   * the risk tier from them, never from local history (#137).
   */
  changedFiles(base: string, head: string): string[] | undefined;
  /** Starts again the failed jobs of the CI runs on a commit; how many runs it started again. */
  rerunFailed(sha: string): number;
  /** Moves an open pull request onto another base branch (#161: the next in a stack, once the one under it merged). */
  retarget(number: string, base: string): void;
  /** The recent merged pull requests, newest first, with who reviewed each; undefined when the forge cannot say. */
  recentReviews(): ReviewedPull[] | undefined;
  /**
   * Asks people (logins, or teams as `org/team`) to review an open pull request; lathe calls it only with those of an
   * approved preview, one at a time, so one refused stops no other. Answers the ones asked: a forge may refuse some, such as one with no access to the repo,
   * or fail part way. It throws only when nobody was asked, with the reason.
   */
  requestReviewers(number: string, reviewers: string[]): string[];
  /** Turns a draft pull request into one ready for review; lathe calls it only after the preview. */
  markReady(number: string): void;
}

/** The operations an external adapter answers, one JSON request per run. */
export type Operation =
  | "capabilities"
  | "viewer"
  | "issue.fetch"
  | "issue.comment"
  | "repo.visibility"
  | "issue.status"
  | "issue.close"
  | "issue.create"
  | "issue.list"
  | "issue.edit"
  | "issue.labels"
  | "issue.milestone"
  | "issue.assign"
  | "issue.relations"
  | "issue.block"
  | "issue.parent"
  | "repo.members"
  | "repo.can-write"
  | "repo.milestones"
  | "repo.labels"
  | "repo.label.create"
  | "pr.view"
  | "pr.create"
  | "pr.edit"
  | "pr.checks"
  | "pr.required"
  | "pr.compare"
  | "pr.files"
  | "pr.rerun"
  | "pr.retarget"
  | "pr.reviews"
  | "pr.reviewers"
  | "pr.ready";

export interface Request {
  op: Operation;
  args: Record<string, string>;
}

/** What an external adapter writes on stdout; `notFound` marks an error about an id that does not exist. */
export type Response = { ok: true; data: unknown } | { ok: false; error: string; notFound?: boolean };

/** What `capabilities` answers. */
export interface Capabilities {
  name: string;
  readOnly: boolean;
  /** The contracts it implements. */
  contracts: ("tracker" | "forge")[];
}

const isString = (v: unknown): v is string => typeof v === "string";

/**
 * Checks an adapter's issue against the contract; throws naming the first field that is wrong. Only
 * the contract's fields come back: anything else an adapter adds never reaches the agent.
 */
export function checkIssue(value: unknown): RawIssue {
  const o = value as Record<string, unknown>;

  if (o === null || typeof o !== "object") throw new Error("issue is not an object");

  for (const key of ["id", "title", "url", "author", "body"]) {
    if (!isString(o[key])) throw new Error(`issue.${key} is not text`);
  }

  if (o.state !== "open" && o.state !== "closed") throw new Error("issue.state is neither open nor closed");

  if (!Array.isArray(o.labels) || !o.labels.every(isString)) throw new Error("issue.labels is not a list of text");

  if (!Array.isArray(o.comments)) throw new Error("issue.comments is not a list");

  for (const [i, c] of (o.comments as Record<string, unknown>[]).entries()) {
    for (const key of ["id", "author", "body", "createdAt"]) {
      if (!isString(c?.[key])) throw new Error(`issue.comments[${i}].${key} is not text`);
    }
  }

  return {
    id: o.id as string,
    title: o.title as string,
    url: o.url as string,
    state: o.state,
    author: o.author as string,
    body: o.body as string,
    labels: [...(o.labels as string[])],
    comments: (o.comments as Record<string, string>[]).map((c) => ({
      id: c.id!,
      author: c.author!,
      body: c.body!,
      createdAt: c.createdAt!,
    })),
  };
}

/** Checks an adapter's pull request against the contract; only its fields come back. */
export function checkPullRequest(value: unknown): PullRequest {
  const o = value as Record<string, unknown>;

  if (o === null || typeof o !== "object") throw new Error("pull request is not an object");

  for (const key of ["number", "url", "head", "base", "headSha"]) {
    if (!isString(o[key])) throw new Error(`pullRequest.${key} is not text`);
  }

  if (o.state !== "open" && o.state !== "closed" && o.state !== "merged")
    throw new Error("pullRequest.state is not open, closed or merged");

  if (o.draft !== undefined && typeof o.draft !== "boolean") throw new Error("pullRequest.draft is neither true nor false");

  return {
    number: o.number as string,
    url: o.url as string,
    state: o.state,
    head: o.head as string,
    base: o.base as string,
    headSha: o.headSha as string,
    ...(o.draft === undefined ? {} : { draft: o.draft }),
  };
}

/** Checks an adapter's recent reviews against the contract; only its fields come back. */
export function checkReviews(value: unknown): ReviewedPull[] {
  if (!Array.isArray(value)) throw new Error("reviews is not a list");

  return value.map((r: Partial<Record<keyof ReviewedPull, unknown>> | null, i) => {
    const { number, files, reviewers } = r ?? {};

    if (!isString(number)) throw new Error(`reviews[${i}].number is not text`);

    if (!Array.isArray(files) || !files.every(isString)) throw new Error(`reviews[${i}].files is not a list of text`);

    if (!Array.isArray(reviewers) || !reviewers.every(isString)) throw new Error(`reviews[${i}].reviewers is not a list of text`);

    return { number, files: [...files], reviewers: [...reviewers] };
  });
}

/**
 * The title and description in an adapter's answer to `pr.view`: undefined when it gives neither or only one,
 * which an adapter may leave out; throws on one that is not text.
 */
export function checkPullRequestText(value: unknown): { title: string; body: string } | undefined {
  const { title, body } = (value ?? {}) as { title?: unknown; body?: unknown };

  for (const [key, v] of Object.entries({ title, body })) {
    if (v !== undefined && !isString(v)) throw new Error(`pullRequest.${key} is not text`);
  }

  return isString(title) && isString(body) ? { title, body } : undefined;
}

const CHECK_STATES = ["success", "failure", "pending", "skipped"];

/** Checks an adapter's list of checks against the contract. */
export function checkRuns(value: unknown): CheckRun[] {
  if (!Array.isArray(value)) throw new Error("checks is not a list");

  return value.map((c: Record<string, unknown>, i) => {
    if (!isString(c?.name)) throw new Error(`checks[${i}].name is not text`);

    if (!CHECK_STATES.includes(c.state as string)) throw new Error(`checks[${i}].state is not one of ${CHECK_STATES.join(", ")}`);

    return { name: c.name, state: c.state as CheckRun["state"], ...(isString(c.url) ? { url: c.url } : {}) };
  });
}

/** Checks an adapter's relations against the contract; throws naming the first field that is wrong. */
export function checkRelations(value: unknown): Relations {
  const o = value as Record<string, unknown> | null;

  if (o === null || typeof o !== "object") throw new Error("relations is not an object");

  const blockers = o.blockers as { id?: unknown; state?: unknown }[];

  if (!Array.isArray(blockers) || !blockers.every((b) => isString(b?.id) && (b.state === "open" || b.state === "closed")))
    throw new Error("relations.blockers is not a list of {id, state}");

  if (o.parent !== null && !isString(o.parent)) throw new Error("relations.parent is neither text nor null");

  if (!Array.isArray(o.children) || !o.children.every(isString)) throw new Error("relations.children is not a list of text");

  return {
    blockers: blockers.map((b) => ({ id: b.id as string, state: b.state as "open" | "closed" })),
    parent: o.parent as string | null,
    children: [...(o.children as string[])],
  };
}
