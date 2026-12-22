/** `lth review <issue> --all`: the lenses a tier asks for, run at once on the same commit, each in its own lth (#176). */
import { spawnSync } from "node:child_process";
import type { Forge, Tracker } from "./contract.ts";
import { act, done, fail, type Result } from "./output.ts";
import { writeFileSync } from "node:fs";
import { taskOf } from "./inspect.ts";
import { type Finding, type Lens, readReview, reviewFile, reviewPlan } from "./review.ts";
import { sameDefect } from "./review-filter.ts";
import { blocks, severityOf } from "./review-rounds.ts";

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

const rank = (f: Finding) => ({ blocker: 0, "should-fix": 1, nit: 2 })[severityOf(f.severity)];

/**
 * Lenses run at once never see each other's findings: once both are sealed on the commit, the security lens's
 * new finding that is the same defect as one of the code lens's is dropped, naming it (C1-1). Its ids.
 */
export function mergeLenses(dir: string, head: string): string[] {
  const code = readReview(dir, "code");
  const security = readReview(dir, "security");

  if (!code || !security || code.head !== head || security.head !== head) return [];

  const carried = new Set(security.earlier.map((e) => e.id));
  const merged: string[] = [];

  security.findings = security.findings.filter((f) => {
    const o = carried.has(f.id) ? undefined : code.findings.find((c) => sameDefect(c, f, blocks, rank));

    if (!o) return true;

    security.dropped.push({ title: f.title, why: `the same defect as ${o.id}, which the other lens raised`, quote: f.quote });
    merged.push(f.id);

    return false;
  });

  if (merged.length > 0) writeFileSync(reviewFile(dir, "security"), JSON.stringify(security, null, 2) + "\n", { mode: 0o600 });

  return merged;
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

  if (toRun.length === 0) return done({ ...data, ran: [] });

  const ran = run(
    issue,
    cwd,
    toRun.map((lens) => ({ lens, declined: declinedFor(lens, declined) })),
    env,
  );
  const { dir } = taskOf(cwd, issue);
  const merged = mergeLenses(dir, data.head);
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
  // A lens stopped only by blockers the merge took away has passed (C1-1).
  const failed = results.filter((r) => {
    if (r.ok) return false;

    const review = readReview(dir, r.lens);
    const onlyBlockers = /blockers to fix \(round \d+ of \d+\): [^;]*$/.test(r.error ?? "");

    return !(merged.length > 0 && onlyBlockers && review?.head === data.head && !review.findings.some(blocks));
  });

  if (failed.length === 0) return done({ head: data.head, ran: results, ...(merged.length > 0 ? { merged } : {}) });

  const error = failed.map((r) => r.error).join("; ");
  const hint = failed.map((r) => r.hint).join("; ");

  const more = { ran: results, ...(merged.length > 0 ? { merged } : {}) };

  return failed.some((r) => r.code === 3) ? act(error, hint, more) : fail(error, hint, more);
}
