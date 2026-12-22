/** `lth review <issue> --all`: the lenses a tier asks for, run at once on the same commit, each in its own lth (#176). */
import { spawnSync } from "node:child_process";
import type { Forge, Tracker } from "./contract.ts";
import { act, done, fail, type Result } from "./output.ts";
import { writeFileSync } from "node:fs";
import { taskOf } from "./inspect.ts";
import {
  deliveredInTask,
  type Finding,
  type Lens,
  LENSES,
  parseDeclined,
  readReview,
  reviewFile,
  reviewPlan,
  type SealedReview,
} from "./review.ts";
import { MERGED, sameDefect } from "./review-filter.ts";
import { blocks, severityOf, stillBlocks } from "./review-rounds.ts";

const LTH = new URL("../bin/lth.js", import.meta.url).pathname;

/** One lens's run, as its lth answered. */
export type LensRun = { lens: Lens; code: number | null; out: string };

/** Runs each lens's `lth review --lens` at once and waits for all; `bin` is the lth to run (a stand-in in tests). */
export function runLenses(
  issue: string,
  cwd: string,
  runs: { lens: Lens; declined?: string }[],
  env: NodeJS.ProcessEnv,
  bin = LTH,
): LensRun[] {
  // A child node waits on both at once: lth's commands are synchronous, and so is this one.
  const script = `
import { spawn } from "node:child_process";
const { bin, issue, runs } = JSON.parse(process.env.LTH_LENS_RUNS);
const one = ({ lens, declined }) => new Promise((res) => {
  const args = [bin, "review", issue, "--lens", lens, ...(declined ? ["--declined", declined] : [])];
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.on("close", (code) => res({ lens, code, out }));
});
process.stdout.write(JSON.stringify(await Promise.all(runs.map(one))));
`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd,
    env: { ...env, LTH_LENS_RUNS: JSON.stringify({ bin, issue, runs }) },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

  if (child.status !== 0) throw new Error(`the lenses could not be run: ${child.stderr || child.error?.message || `exit ${child.status}`}`);

  return JSON.parse(child.stdout) as LensRun[];
}

/** A finding that blocks ranks above any that does not, a note older than the change included (S3-1). */
const rank = (f: Finding) => (blocks(f) ? 0 : 1 + { blocker: 0, "should-fix": 1, nit: 2 }[severityOf(f.severity)]);

/**
 * Lenses run at once never see each other's findings: once both are sealed on the commit, of a new finding and
 * the other lens's same defect, the less severe one is dropped, naming the one kept; a tie keeps the code lens's
 * (C1-1, C2-2). The ids dropped.
 */
export function mergeLenses(dir: string, head: string): string[] {
  const code = readReview(dir, "code");
  const security = readReview(dir, "security");

  if (!code || !security || code.head !== head || security.head !== head) return [];

  const carried = (r: SealedReview) => new Set(r.earlier.map((e) => e.id));
  const old = { code: carried(code), security: carried(security) };
  const gone = new Set<string>();

  const drop = (r: SealedReview, f: Finding, kept: Finding) => {
    r.dropped.push({ title: f.title, why: `the same defect as ${kept.id}, which the other lens raised`, quote: f.quote });
    gone.add(f.id);
  };

  // A blocker merges only into a finding that still blocks, never into a note or one the user delivered (S1-1).
  const delivered = deliveredInTask(dir);
  const holds = (kept: Finding, gone_: Finding) => !blocks(gone_) || stillBlocks(kept, delivered);

  // The less severe goes; a tie keeps the code lens's. A finding carried from an earlier round stays, with its
  // history: a new one of the same defect goes into it when it is at least as severe, else both stay (C3-3, #190).
  // Two carried ones are left as they are.
  const merge = (c: Finding, s: Finding) => {
    const cOld = old.code.has(c.id);
    const sOld = old.security.has(s.id);

    if (cOld && sOld) return;

    if (cOld || sOld) {
      const [carriedOne, fresh, freshIn, carriedIn] = cOld ? ([c, s, security, code] as const) : ([s, c, code, security] as const);

      if (rank(carriedOne) <= rank(fresh) && holds(carriedOne, fresh)) drop(freshIn, fresh, carriedOne);
      // A carried one less severe goes, settled in its history, so it is not carried again: the same pair goes the
      // same way whether the other was raised this round or carried (#190).
      else if (rank(fresh) < rank(carriedOne) && holds(fresh, carriedOne)) {
        const was = carriedIn.earlier.find((e) => e.id === carriedOne.id);

        if (was) was.status = `${MERGED}: the same defect as ${fresh.id}, which the other lens raised`;

        drop(carriedIn, carriedOne, fresh);
      }

      return;
    }

    if (rank(c) <= rank(s) && holds(c, s)) drop(security, s, c);
    else if (rank(s) < rank(c) && holds(s, c)) drop(code, c, s);
  };

  for (const s of security.findings) {
    // Every code finding of the same defect, the most severe first, so a note listed first never hides the
    // blocker after it (C4-1, #190).
    const matches = code.findings
      .filter((o) => !gone.has(o.id) && (sameDefect(o, s, blocks, rank) || sameDefect(s, o, blocks, rank)))
      .sort((a, b) => rank(a) - rank(b));

    for (const c of matches) {
      if (gone.has(s.id)) break;

      merge(c, s);
    }
  }

  for (const [lens, r] of [
    ["code", code],
    ["security", security],
  ] as const) {
    const before = r.findings.length;

    r.findings = r.findings.filter((f) => !gone.has(f.id));

    if (r.findings.length !== before) writeFileSync(reviewFile(dir, lens), JSON.stringify(r, null, 2) + "\n", { mode: 0o600 });
  }

  return [...gone];
}

/** A lens's answer naming its blockers, and the decisions that wait after them. */
const BLOCKERS = /^(\d+) \w+ blockers to fix \(round (\d+) of (\d+)\): .*?((?:; [^;]* wait for the user's decision)?)$/s;

/** A lens's answer when it parked the task, and the decisions that wait after it. */
const PARKED =
  /^after (\d+) rounds, the blockers .*? are still open: the task is parked for the user((?:; [^;]* wait for the user's decision)?)$/s;

/** "; A, B wait for the user's decision" without the ids the merge took away; empty when none is left. */
function withoutMerged(waiting: string, merged: string[]): string {
  const m = /^; (.*) wait for the user's decision$/s.exec(waiting);

  if (!m) return waiting;

  const left = m[1]!.split(", ").filter((id) => !merged.includes(id));

  return left.length > 0 ? `; ${left.join(", ")} wait for the user's decision` : "";
}

/** The author's declines, each to the lens whose finding it is: C to code, S to security. */
function declinedFor(lens: Lens, declined: string | undefined): string | undefined {
  const mine = (declined ?? "")
    .split(/;\s*(?=[A-Za-z]\d+-\d+\s*=)/)
    .filter((part) => part.trim().toUpperCase().startsWith(lens[0]!.toUpperCase()));

  return mine.length > 0 ? mine.join("; ") : undefined;
}

export function reviewAll(
  tracker: Tracker,
  issue: string,
  cwd: string,
  forge: Forge | undefined,
  declined: string | undefined,
  env: NodeJS.ProcessEnv,
  run = runLenses,
): Result {
  const plan = reviewPlan(tracker, issue, cwd, forge);

  if (!plan.ok) return plan;

  const data = plan.data as { reviews: { lens: Lens; review: string }[]; next: string; head: string };
  // A lens with a decline runs again even when it passed: the author answered one of its notes.
  const toRun = data.reviews.filter((r) => !r.review.startsWith("passed") || declinedFor(r.lens, declined)).map((r) => r.lens);

  if (/ first: /.test(data.next)) return act(data.next, data.next);

  // A decline goes to the lens whose finding it is: one for a lens this tier does not run, or of no lens, is
  // refused rather than dropped without a word (#180, C1-4).
  // An id its lens's last round does not have is refused before any lens runs, so a typo costs no round (C1-5).
  const tier = data.reviews.map((r) => r.lens);
  const { dir } = taskOf(cwd, issue);
  const stray = Object.keys(parseDeclined(declined)).filter((id) => {
    const lens = LENSES.find((l) => id.toUpperCase().startsWith(l[0]!.toUpperCase()));

    return lens === undefined || !tier.includes(lens) || !readReview(dir, lens)?.findings.some((f) => f.id === id);
  });

  if (stray.length > 0) {
    return act(
      `no lens of this tier (${tier.join(", ") || "none"}) has ${stray.join(", ")} in its last round`,
      `decline only the findings of the lenses lth review ${issue} names; one of another lens: lth review ${issue} --lens <lens> --declined "<id>=<why>"`,
    );
  }

  if (toRun.length === 0) return done({ ...data, ran: [] });

  const ran = run(
    issue,
    cwd,
    toRun.map((lens) => ({ lens, declined: declinedFor(lens, declined) })),
    env,
  );
  const merged = mergeLenses(dir, data.head);
  const { head } = data;
  const results = ran.map(({ lens, code, out }) => {
    try {
      return { lens, ...(JSON.parse(out) as Result) };
    } catch {
      return {
        lens,
        ok: false,
        code: 1 as const,
        error: `the ${lens} lens answered nothing lathe can read (exit ${code})`,
        hint: `run it alone: lth review ${issue} --lens ${lens}`,
      };
    }
  });
  // After the merge, each lens's answer names only the blockers still open, in `ran` too (C1-1, #180's C2-6, #190);
  // one stopped only by blockers the merge took away has passed, unless it parked the task: that is said (#190).
  const after = results.map((r) => {
    const review = readReview(dir, r.lens);
    const sealed = r.data as { findings?: Finding[] } | undefined;
    // What the lens's answer holds of its findings: only those the merge left.
    const data =
      merged.length > 0 && sealed?.findings ? { ...sealed, findings: sealed.findings.filter((f) => !merged.includes(f.id)) } : r.data;

    if (r.ok) return { ...r, data };

    // An answer that only names decisions waiting: without those the merge took away, or a pass (C3-2).
    if (merged.length > 0 && /^[^;]* wait for the user's decision$/.test(r.error ?? "")) {
      const left = withoutMerged(`; ${r.error}`, merged);

      return left ? { ...r, data, error: left.slice(2) } : { lens: r.lens, ok: true as const, code: 0 as const, data };
    }

    const said = BLOCKERS.exec(r.error ?? "");
    const parked = PARKED.exec(r.error ?? "");

    if (merged.length === 0 || (!said && !parked) || review?.head !== head) return { ...r, data };

    const delivered = deliveredInTask(dir);
    const open = review.findings.filter((f) => stillBlocks(f, delivered));
    // The decisions that wait, without those the merge took away (C3-2).
    const waiting = withoutMerged((said ? said[4] : parked![2]) ?? "", merged);

    if (open.length === 0 && parked) {
      return {
        ...r,
        data,
        error: `the ${r.lens} lens parked the task after ${parked[1]} rounds on blockers the merge has since folded into the other lens's; the task stays parked for the user${waiting}`,
      };
    }

    if (open.length === 0)
      return waiting ? { ...r, data, error: waiting.replace(/^; /, "") } : { lens: r.lens, ok: true as const, code: 0 as const, data };

    const error = said
      ? `${open.length} ${r.lens} blockers to fix (round ${said[2]} of ${said[3]}): ${open.map((f) => `${f.id} ${f.title}`).join("; ")}`
      : `after ${parked![1]} rounds, the blockers ${open.map((f) => f.id).join(", ")} are still open: the task is parked for the user`;

    return { ...r, data, error: `${error}${waiting}` };
  });
  const failed = after.filter((r) => !r.ok);

  if (failed.length === 0) return done({ head: data.head, ran: after, ...(merged.length > 0 ? { merged } : {}) });

  const error = failed.map((r) => r.error).join("; ");
  const hint = failed.map((r) => r.hint).join("; ");

  const more = { ran: after, ...(merged.length > 0 ? { merged } : {}) };

  return failed.some((r) => r.code === 3) ? act(error, hint, more) : fail(error, hint, more);
}
