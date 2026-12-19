import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerQueued, decisionsOf } from "../src/decisions.ts";
import { tempDir } from "./helpers.ts";

const work = (...lines: string[]) =>
  `# 6\n\n## Decisions\n\n${lines.join("\n")}\n\n## Summary\n\n- [queue] not a decision — Proposal: no\n`;

test("a queued decision with its proposal does not block; a blocking one, or one queued without a proposal, does", () => {
  const d = decisionsOf(
    work(
      "- [blocking] Ship to everyone or to the team first?",
      "- [queue] Name the flag --all or --every? — Proposal: --all, as git does",
      "- [queue] Keep the old output?",
      "- [queue] Sort by date? — Proposal:",
      "- [answered] Drop the cache? — Answer: yes",
    ),
  );

  assert.deepEqual(d.blocking, [
    "[blocking] Ship to everyone or to the team first?",
    "[queue] Keep the old output?",
    "[queue] Sort by date? — Proposal:",
  ]);
  assert.equal(d.queued.length, 1, "only the queued line with a proposal, and only in Decisions");
  assert.equal(d.queued[0]!.doubt, "Name the flag --all or --every?");
  assert.equal(d.queued[0]!.proposal, "--all, as git does");
});

test("answering a queued decision marks it answered with the answer, and leaves the rest of the work file", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "work.md");
  const text = work("- [queue] Name the flag? — Proposal: --all", "- [queue] Sort by date? — Proposal: yes");

  writeFileSync(file, text);

  const [first, second] = decisionsOf(text).queued;

  assert.deepEqual(answerQueued(dir, [first!.id], "the proposal, accepted in the preview"), [first!.id]);

  const after = readFileSync(file, "utf8");

  assert.match(after, /- \[answered\] Name the flag\? — Proposal: --all — Answer: the proposal, accepted in the preview\n/);
  assert.deepEqual(
    decisionsOf(after).queued.map((q) => q.id),
    [second!.id],
  );
  assert.match(after, /## Summary\n\n- \[queue\] not a decision/, "outside Decisions nothing changes");
});
