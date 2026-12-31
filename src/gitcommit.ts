/** A commit made with no checkout: neither the user's files nor their index are touched (#343, #360). */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitWith } from "./git.ts";
import { LthError } from "./output.ts";

/** Commits the files over those of `start` on a new branch; one that exists already is never moved. */
export function commitApart(
  root: string,
  start: string,
  branch: string,
  message: string,
  files: { file: string; text: string | Buffer }[],
  by: string,
): string {
  const folder = mkdtempSync(join(tmpdir(), "lth-index-"));
  // An index of its own: the user's stays as it is.
  const index = { GIT_INDEX_FILE: join(folder, "index") };

  const run = (input: string | Buffer, ...args: string[]) => {
    const r = gitWith(root, index, Buffer.from(input), ...args);

    if (!r.ok) throw new LthError(`git ${args[0]} failed, so there is no branch: ${r.err}`, "fix what git says, then run it again");

    return r.out.toString("utf8").trim();
  };

  try {
    run("", "read-tree", start);

    // The bytes go in as they are: no filter of the repo's, nor a line ending, changes a page.
    const entries = files.map(({ file, text }) => `100644 ${run(text, "hash-object", "-w", "--no-filters", "--stdin")}\t${file}\0`);

    run(entries.join(""), "update-index", "--add", "-z", "--index-info");

    const tree = run("", "write-tree", "--missing-ok");
    // `git commit` signs when the user asked for it; its plumbing has to be told.
    const sign = git(root, "config", "--type=bool", "commit.gpgsign").out === "true" ? ["-S"] : [];
    const made = run(message, "commit-tree", ...sign, "-p", start, tree);

    run("", "update-ref", "-m", by, `refs/heads/${branch}`, made, "0".repeat(made.length));

    return made;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
