/** What `lth check` leaves of a flow (ADR 0038): its record in the task's folder and its lines in the work file's evidence. */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Heard } from "./check-browser.ts";
import { LthError } from "./output.ts";
import { headingLines, taskFiles } from "./task.ts";

export interface FlowRecord {
  flow: string;
  result: "passed" | "failed" | "not run";
  /** Why it was not run. */
  reason?: string;
  /** The commit it was walked on, and whether the checkout had changes not in it. */
  head: string;
  uncommitted: boolean;
  /** Where the app answered. */
  url?: string;
  at: string;
  steps: { step: string; did: "done" | "failed" | "not reached"; why?: string }[];
  /** The pictures beside the record, by their file's name. */
  screenshots: string[];
  consoleErrors: Heard;
  failedRequests: Heard;
}

const MAX_TEXT = 500;

/** How many of the page's messages the evidence repeats, and how much of each; the record has more. */
const SHOWN = 5;
const SHOWN_TEXT = 200;

/** Text a page or the browser wrote, on one line and cut: it can start no heading, list or decision in the work file. */
export function oneLine(text: string, max = MAX_TEXT): string {
  const line = stripVTControlCharacters(text)
    .replace(/[\s\p{C}]+/gu, " ")
    .trim();

  return line.length > max ? `${line.slice(0, max)}…` : line;
}

export const checksFolder = (dir: string) => join(dir, "checks");

/**
 * Keeps the record as the flow's last word, in the place of an earlier one and its pictures; `folder`, where the
 * walk left its pictures, becomes the record's.
 */
export function keepRecord(dir: string, record: FlowRecord, folder: string): string {
  const kept = join(checksFolder(dir), record.flow);

  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "flow.json"), JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  rmSync(kept, { recursive: true, force: true });
  renameSync(folder, kept);
  writeEvidence(dir, record);

  return kept;
}

/** The record of each flow of the task, by its name's order; a walk still under way (a folder with a dot) is none. */
export function readRecords(dir: string): FlowRecord[] {
  const folder = checksFolder(dir);

  if (!existsSync(folder)) return [];

  return readdirSync(folder)
    .filter((name) => !name.startsWith(".") && existsSync(join(folder, name, "flow.json")))
    .sort()
    .map((name) => {
      const file = join(folder, name, "flow.json");

      try {
        return JSON.parse(readFileSync(file, "utf8")) as FlowRecord;
      } catch {
        throw new LthError(`${file} is not valid JSON`, "only lth check writes it: walk the flow again");
      }
    });
}

const heardLine = (what: string, { count, first }: Heard) => {
  const shown = first.slice(0, SHOWN).map((t) => JSON.stringify(oneLine(t, SHOWN_TEXT)));
  const more = count > shown.length ? "; the rest in flow.json" : "";

  return `  - ${what}: ${count === 0 ? "none" : `${count}: ${shown.join("; ")}${more}`}`;
};

const opening = (flow: string) => `- lth check \`${flow}\`: `;

/** The flow's lines in the evidence. Its pictures are named from the task's folder, never by a path of this machine. */
function evidenceLines(r: FlowRecord): string[] {
  if (r.result === "not run") return [`${opening(r.flow)}not run: ${oneLine(r.reason ?? "")}`];

  const done = r.steps.filter((s) => s.did === "done").length;
  const on = `${r.head.slice(0, 7)}${r.uncommitted ? " with uncommitted changes" : ""}`;

  return [
    `${opening(r.flow)}${r.result}, ${done} of ${r.steps.length} steps, on ${on}, at ${r.url}`,
    ...r.steps.map((s) => `  - ${oneLine(s.step, SHOWN_TEXT)}: ${s.did}${s.why ? ` (${oneLine(s.why, SHOWN_TEXT)})` : ""}`),
    `  - Screenshots: ${r.screenshots.map((s) => `checks/${r.flow}/${s}`).join(", ") || "none"}`,
    heardLine("Console errors", r.consoleErrors),
    heardLine("Failed requests", r.failedRequests),
  ];
}

/** Puts the flow's lines at the end of the work file's `## Evidence`, in the place of its earlier ones; the rest is the agent's. */
function writeEvidence(dir: string, record: FlowRecord): void {
  const file = taskFiles(dir).work;
  const lines = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/) : [];
  const heading = headingLines(lines);
  const at = lines.findIndex((l, i) => heading[i] && l.trim().toLowerCase() === "## evidence");
  const next = heading.findIndex((h, i) => i > at && h);
  const start = at < 0 ? lines.length : at + 1;
  const end = at < 0 || next < 0 ? lines.length : next;
  const own = lines.slice(start, end);
  const from = own.findIndex((l) => l.startsWith(opening(record.flow)));

  if (from >= 0) {
    const after = own.findIndex((l, i) => i > from && !l.startsWith("  "));

    own.splice(from, (after < 0 ? own.length : after) - from);
  }

  while (own.at(-1)?.trim() === "") own.pop();

  // Under the agent's text, a blank line apart; under another flow's lines, right after them.
  const apart = own.length > 0 && !/^( {2}|- lth check `)/.test(own.at(-1)!);

  writeFileSync(
    file,
    [
      ...lines.slice(0, start),
      ...(at < 0 ? ["## Evidence"] : []),
      ...(own.length === 0 ? [""] : own),
      ...(apart ? [""] : []),
      ...evidenceLines(record),
      "",
      ...lines.slice(end),
    ].join("\n"),
    { mode: 0o600 },
  );
}
