/** What the `ui` lens has beside the others (ADR 0039): the records of the task's flows, and the finding when none was walked. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checksFolder, type FlowRecord, readRecords } from "./check-record.ts";
import type { Finding } from "./review.ts";
import { FOR_THE_USER } from "./review-filter.ts";

/** A flow's record as the reviewer gets it: whether it was walked on this commit, and its screenshots where it can read them. */
type ShownFlow = FlowRecord & { thisCommit: boolean };

/** The records of the task's flows, for the reviewer. */
export const flowsOf = (dir: string, head: string): ShownFlow[] =>
  readRecords(dir).map((r) => ({
    ...r,
    thisCommit: r.result !== "not run" && r.head === head && !r.uncommitted,
    screenshots: r.screenshots.map((s) => join(checksFolder(dir), r.flow, s)),
  }));

/** The records as a hash, with when each was walked and its pictures: any later walk is something new for the lens to read (C3-1). */
export function flowsHash(dir: string): string {
  const hash = createHash("sha256");

  for (const record of readRecords(dir)) {
    hash.update(JSON.stringify(record));

    for (const shot of record.screenshots) {
      const file = join(checksFolder(dir), record.flow, shot);
      const picture = existsSync(file) ? readFileSync(file) : "";

      hash.update(`\n${createHash("sha256").update(picture).digest("hex")}\n`);
    }
  }

  return hash.digest("hex");
}

/** The class of the finding lathe itself raises, which no reviewer's can be taken for: theirs always quote code. */
const NO_FLOW = "no-flow-walked";

const isNoFlow = (f: Finding) => f.class === NO_FLOW && f.kind === "decision" && f.quote.path === "";

/**
 * What lathe itself says of the flows: a decision for the user when none was walked, whatever the reviewer answered.
 * One raised before is carried or stays answered; once a flow is walked, one still open is settled.
 */
export function noFlow(flows: FlowRecord[], earlier: (Finding & { status: string })[], id: string): Finding | undefined {
  const before = earlier.findLast(isNoFlow);

  if (flows.some((f) => f.result !== "not run")) {
    if (before?.status === FOR_THE_USER) before.status = "fixed: a flow was walked since";

    return undefined;
  }

  if (before && !before.status.startsWith("fixed")) return undefined;

  const why = flows.map((f) => `${f.flow} was not run (${f.reason ?? "no reason recorded"})`).join("; ");

  return {
    id,
    title: "the change touches the interface, and none of its flows was walked in the browser",
    severity: "should-fix",
    kind: "decision",
    class: NO_FLOW,
    quote: { path: "", line: 0, text: "" },
    confirm: "lth check walks a flow and records it",
    scenario: `${why || "no flow is recorded for the task"}: the review read only the code, so what the user sees may not work`,
  };
}
