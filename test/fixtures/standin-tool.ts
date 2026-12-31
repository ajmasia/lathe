/**
 * A stand-in external adapter (ADR 0005): one JSON request on stdin, one JSON answer on stdout. It
 * keeps one issue in memory; STANDIN_READONLY=1 makes it refuse writes, STANDIN_BROKEN=1 makes it
 * answer something that is not the contract.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } from "node:fs";

const request = JSON.parse(readFileSync(0, "utf8")) as { op: string; args: Record<string, string> };

if (process.env.FAKE_TOOL_LOG) appendFileSync(process.env.FAKE_TOOL_LOG, request.op + "\n");

const readOnly = process.env.STANDIN_READONLY === "1";
// Written synchronously, so a large answer is never cut by the process ending.
const answer = (value: unknown) => writeSync(1, JSON.stringify(value) + "\n");

const id = process.env.STANDIN_ID ?? "7";
const issue = {
  id,
  title: "A stand-in issue",
  url: "https://tracker.example.org/7",
  state: "open",
  author: process.env.STANDIN_AUTHOR ?? "someone-else",
  body: "Please look at this.\n\n## Criteria\n- [ ] It works.",
  labels: ["bug"],
  comments:
    process.env.STANDIN_BIG === "1"
      ? Array.from({ length: 600 }, (_, i) => ({
          id: `c${i}`,
          author: "standin-user",
          body: "z".repeat(3000),
          createdAt: "2026-12-14T00:00:00Z",
        }))
      : [{ id: "c1", author: "standin-user", body: "Mine.", createdAt: "2026-12-14T00:00:00Z" }],
};

if (process.env.STANDIN_BROKEN === "1") answer({ ok: true, data: { id: 7 } });
else if (request.op === "capabilities")
  answer({ ok: true, data: { name: "standin", readOnly, contracts: (process.env.STANDIN_CONTRACTS ?? "tracker,forge").split(",") } });
else if (request.op === "viewer") answer({ ok: true, data: "standin-user" });
else if (request.op === "issue.fetch") {
  answer(request.args.id === id ? { ok: true, data: issue } : { ok: false, error: `issue ${request.args.id} not found`, notFound: true });
} else if (request.op === "issue.comment" && process.env.STANDIN_SLOW_POST === "1") {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
} else if (request.op === "issue.comment") {
  answer(readOnly ? { ok: false, error: "this adapter is read-only" } : { ok: true, data: { url: "https://tracker.example.org/7#c2" } });
} else if (request.op === "repo.visibility" && process.env.STANDIN_VISIBILITY) {
  answer({ ok: true, data: process.env.STANDIN_VISIBILITY });
} else if (request.op === "issue.status") {
  answer(
    readOnly || process.env.STANDIN_STATUS_FAILS === "1"
      ? { ok: false, error: readOnly ? "this adapter is read-only" : "the tracker is down" }
      : { ok: true, data: null },
  );
} else if (request.op === "issue.close") {
  answer(readOnly ? { ok: false, error: "this adapter is read-only" } : { ok: true, data: "closed" });
} else if (request.op === "repo.labels") {
  answer({ ok: true, data: ["bug", "feature"] });
} else if (request.op === "repo.label.create" && process.env.STANDIN_NO_CREATE_LABEL !== "1") {
  answer(readOnly ? { ok: false, error: "this adapter is read-only" } : { ok: true, data: null });
} else if (request.op === "issue.create" && process.env.STANDIN_CREATE_BROKEN === "1") {
  answer({ ok: true, data: { id: 8, url: "https://tracker.example.org/8" } });
} else if (request.op === "issue.create") {
  answer(
    readOnly ? { ok: false, error: "this adapter is read-only" } : { ok: true, data: { id: "8", url: "https://tracker.example.org/8" } },
  );
} else if (request.op === "issue.list") {
  answer({ ok: true, data: [{ id, title: issue.title, state: "open", author: issue.author, labels: issue.labels }] });
} else if (request.op === "repo.milestones") {
  answer({ ok: true, data: ["v1"] });
} else if (request.op === "repo.members") {
  answer({
    ok: true,
    data: [
      { id: "standin-user", name: "Standin User", label: "standin-user" },
      { id: "u2", name: "Second", email: "second@example.invalid", label: "second" },
    ],
  });
} else if (request.op === "repo.can-write" && process.env.STANDIN_WRITERS !== undefined) {
  answer({ ok: true, data: process.env.STANDIN_WRITERS.split(",").includes(request.args.author!) });
} else if (["issue.relations", "issue.block", "issue.parent"].includes(request.op) && process.env.STANDIN_NO_RELATIONS === "1") {
  answer({ ok: false, error: `unknown operation ${request.op}` });
} else if (request.op === "issue.relations") {
  // STANDIN_RELATIONS names a file that keeps what was recorded: { blockers, parent } by issue id.
  const kept = relationsKept();
  const own = kept[request.args.id!] ?? { blockers: [], parent: null };

  answer({
    ok: true,
    data: {
      blockers: own.blockers.map((b) => ({ id: b, state: b === "1" ? "closed" : "open" })),
      parent: own.parent,
      children: Object.keys(kept).filter((k) => kept[k]!.parent === request.args.id),
    },
  });
} else if (
  ["issue.edit", "issue.labels", "issue.milestone", "issue.assign", "issue.block", "issue.parent"].includes(request.op) &&
  readOnly
) {
  answer({ ok: false, error: "this adapter is read-only" });
} else if (request.op === "issue.edit") {
  answer({ ok: true, data: { url: issue.url } });
} else if (request.op === "issue.labels") {
  const add = JSON.parse(request.args.add ?? "[]") as string[];
  const remove = JSON.parse(request.args.remove ?? "[]") as string[];

  answer({ ok: true, data: [...new Set([...issue.labels, ...add])].filter((l) => !remove.includes(l)) });
} else if (request.op === "issue.assign") {
  const add = JSON.parse(request.args.add ?? "[]") as string[];
  const remove = JSON.parse(request.args.remove ?? "[]") as string[];

  answer({ ok: true, data: add.filter((a) => !remove.includes(a)) });
} else if (request.op === "issue.milestone") {
  answer({ ok: true, data: null });
} else if (request.op === "issue.block") {
  const kept = relationsKept();
  const own = (kept[request.args.id!] ??= { blockers: [], parent: null });

  own.blockers =
    request.args.remove === "true"
      ? own.blockers.filter((b) => b !== request.args.blocker)
      : [...new Set([...own.blockers, request.args.blocker!])];
  keepRelations(kept);
  answer({ ok: true, data: "recorded" });
} else if (request.op === "issue.parent") {
  const kept = relationsKept();

  (kept[request.args.id!] ??= { blockers: [], parent: null }).parent = request.args.parent || null;
  keepRelations(kept);
  answer({ ok: true, data: null });
} else if (request.op === "pr.view") {
  // STANDIN_PR=open|merged gives the branch a pull request; unset, it has none. STANDIN_PR_TEXT=1 adds its title and body.
  const state = process.env.STANDIN_PR;

  answer({
    ok: true,
    data: state
      ? {
          number: "12",
          url: "https://forge.example.org/pr/12",
          state,
          head: request.args.head,
          base: "main",
          headSha: "a".repeat(40),
          draft: true,
          ...(process.env.STANDIN_PR_TEXT === "1" ? { title: "feat(x): y", body: "b" } : {}),
        }
      : null,
  });
} else if (request.op === "pr.create") {
  answer(
    readOnly
      ? { ok: false, error: "this adapter is read-only" }
      : { ok: true, data: { number: "12", url: "https://forge.example.org/pr/12" } },
  );
} else if (request.op === "pr.checks") {
  answer({ ok: true, data: [{ name: "test", state: "success" }] });
} else if (request.op === "pr.required") {
  answer({ ok: true, data: ["test"] });
} else if (request.op === "pr.compare") {
  answer({ ok: true, data: { baseSha: "b".repeat(40), behindBy: 0 } });
} else if (request.op === "pr.files") {
  answer({ ok: true, data: ["src/a.ts"] });
} else if (request.op === "pr.retarget") {
  answer(readOnly ? { ok: false, error: "this adapter is read-only" } : { ok: true, data: null });
} else if (request.op === "pr.edit" && process.env.STANDIN_NO_EDIT !== "1") {
  answer(readOnly ? { ok: false, error: "this adapter is read-only" } : { ok: true, data: null });
} else if (request.op === "pr.reviews" && process.env.STANDIN_NO_REVIEWS !== "1") {
  answer({ ok: true, data: [{ number: "3", files: ["src/a.ts"], reviewers: ["second"], title: "text by others" }] });
} else if (request.op === "pr.reviewers") {
  answer(readOnly ? { ok: false, error: "this adapter is read-only" } : { ok: true, data: JSON.parse(request.args.reviewers!) });
} else if (request.op === "pr.ready") {
  answer(readOnly ? { ok: false, error: "this adapter is read-only" } : { ok: true, data: null });
} else if (request.op === "pr.rerun") {
  answer(readOnly ? { ok: false, error: "this adapter is read-only" } : { ok: true, data: 0 });
} else answer({ ok: false, error: `unknown operation ${request.op}` });

function relationsKept(): Record<string, { blockers: string[]; parent: string | null }> {
  const file = process.env.STANDIN_RELATIONS;

  return file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

function keepRelations(kept: Record<string, { blockers: string[]; parent: string | null }>) {
  if (process.env.STANDIN_RELATIONS) writeFileSync(process.env.STANDIN_RELATIONS, JSON.stringify(kept));
}
