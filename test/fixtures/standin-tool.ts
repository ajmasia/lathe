/**
 * A stand-in external adapter (ADR 0005): one JSON request on stdin, one JSON answer on stdout. It
 * keeps one issue in memory; STANDIN_READONLY=1 makes it refuse writes, STANDIN_BROKEN=1 makes it
 * answer something that is not the contract.
 */
import { readFileSync } from "node:fs";

const request = JSON.parse(readFileSync(0, "utf8")) as { op: string; args: Record<string, string> };
const readOnly = process.env.STANDIN_READONLY === "1";
const answer = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");

const issue = {
  id: "7",
  title: "A stand-in issue",
  url: "https://tracker.example.org/7",
  state: "open",
  author: "someone-else",
  body: "Please look at this.",
  labels: ["bug"],
  comments: [{ id: "c1", author: "standin-user", body: "Mine.", createdAt: "2026-12-14T00:00:00Z" }],
};

if (process.env.STANDIN_BROKEN === "1") answer({ ok: true, data: { id: 7 } });
else if (request.op === "capabilities") answer({ ok: true, data: { name: "standin", readOnly, contracts: ["tracker", "forge"] } });
else if (request.op === "viewer") answer({ ok: true, data: "standin-user" });
else if (request.op === "issue.fetch") {
  answer(request.args.id === "7" ? { ok: true, data: issue } : { ok: false, error: `issue ${request.args.id} not found`, notFound: true });
} else if (request.op === "issue.comment") {
  answer(readOnly ? { ok: false, error: "this adapter is read-only" } : { ok: true, data: { url: "https://tracker.example.org/7#c2" } });
} else answer({ ok: false, error: `unknown operation ${request.op}` });
