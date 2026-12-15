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

export interface Tracker {
  name: string;
  /** A read-only adapter refuses every write. */
  readOnly: boolean;
  /** The login the adapter acts as: text by anyone else is marked as by others. */
  viewer(): string;
  fetchIssue(id: string): RawIssue;
  /** Posts a comment exactly as given; lathe calls it only after the scanner and the preview. */
  comment(id: string, body: string): { url: string };
  /** Who can read what it publishes; `unknown` when it cannot tell, which lathe treats as public. */
  visibility(): Visibility;
  /** Moves the issue to a workflow status (`in-progress`), replacing the status it had. */
  setStatus(id: string, status: string): void;
}

export type Visibility = "public" | "private" | "unknown";

export interface Forge {
  name: string;
  readOnly: boolean;
  viewer(): string;
}

/** The operations an external adapter answers, one JSON request per run. */
export type Operation = "capabilities" | "viewer" | "issue.fetch" | "issue.comment" | "repo.visibility" | "issue.status";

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
