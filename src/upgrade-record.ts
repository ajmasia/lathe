/**
 * What `lth setup upgrade` keeps on this machine of a move it made (#344, ADR 0050): where the wiki was and went, what was
 * copied, and what the user did not share. Where things stand is read from the repo and the wiki; this only tells a page
 * that changed since the copy from one the pull request's review changed.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { repoStateDir } from "./paths.ts";

export interface Moved {
  /** Where the wiki was, once another place is in use. */
  from?: string;
  /** The folder outside the repo the user chose. */
  to?: string;
  /** What went on a branch, each file with the content it had. */
  copied?: Record<string, string>;
  /** The shared file beside the old wiki, as it was then. */
  shared?: string;
  /** The settings the user did not share. */
  left?: string[];
}

const fileOf = (id: string) => join(repoStateDir(id), "wiki-moved.json");

export function movedOf(id: string): Moved {
  try {
    const kept: unknown = JSON.parse(readFileSync(fileOf(id), "utf8"));

    return kept !== null && typeof kept === "object" ? (kept as Moved) : {};
  } catch {
    // Without it nothing is lost: the repo's history answers in its place.
    return {};
  }
}

export function keepMoved(id: string, next: Moved): void {
  mkdirSync(dirname(fileOf(id)), { recursive: true, mode: 0o700 });
  writeFileSync(fileOf(id), JSON.stringify({ ...movedOf(id), ...next }) + "\n", { mode: 0o600 });
}

export const contentOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Every file with the content it has. */
export const contentsOf = (files: Map<string, Buffer>): Record<string, string> =>
  Object.fromEntries([...files].map(([path, bytes]) => [path, contentOf(bytes)]));
