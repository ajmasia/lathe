/** `lth review <issue> --all`: the lenses a tier asks for, run at once on the same commit, each in its own lth (#176). */
import { spawnSync } from "node:child_process";
import type { Forge, Tracker } from "./contract.ts";
import { act, done, fail, type Result } from "./output.ts";
import { writeFileSync } from "node:fs";
import { taskOf } from "./inspect.ts";
import { type Finding, type Lens, LENSES, parseDeclined, readReview, reviewFile, reviewPlan, type SealedReview } from "./review.ts";
import { sameDefect } from "./review-filter.ts";
import { blocks, deliveredOf, severityOf, stillBlocks } from "./review-rounds.ts";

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

  for (const s of security.findings) {
    const c = code.findings.find((o) => !gone.has(o.id) && (sameDefect(o, s, blocks, rank) || sameDefect(s, o, blocks, rank)));

    if (!c) continue;

    // The less severe goes, unless it was carried from an earlier round: then neither does.
    if (rank(c) <= rank(s) && !old.security.has(s.id)) drop(security, s, c);
    else if (rank(s) < rank(c) && !old.code.has(c.id)) drop(code, c, s);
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
  // After the merge, each lens's answer names only the blockers still open; one stopped only by blockers the merge
  // took away has passed (C1-1, #180's C2-6).
  const failed = results.flatMap((r) => {
    if (r.ok) return [];

    const review = readReview(dir, r.lens);
    const said = BLOCKERS.exec(r.error ?? "");
    const parked = PARKED.exec(r.error ?? "");

    if (merged.length === 0 || (!said && !parked) || review?.head !== data.head) return [r];

    const delivered = deliveredOf(dir, [...review.earlier, ...review.findings]);
    const open = review.findings.filter((f) => stillBlocks(f, delivered));
    const waiting = (said ? said[4] : parked![2]) ?? "";

    if (open.length === 0) return waiting ? [{ ...r, error: waiting.replace(/^; /, "") }] : [];

    const error = said
      ? `${open.length} ${r.lens} blockers to fix (round ${said[2]} of ${said[3]}): ${open.map((f) => `${f.id} ${f.title}`).join("; ")}`
      : `after ${parked![1]} rounds, the blockers ${open.map((f) => f.id).join(", ")} are still open: the task is parked for the user`;

    return [{ ...r, error: `${error}${waiting}` }];
  });

  if (failed.length === 0) return done({ head: data.head, ran: results, ...(merged.length > 0 ? { merged } : {}) });

  const error = failed.map((r) => r.error).join("; ");
  const hint = failed.map((r) => r.hint).join("; ");

  const more = { ran: results, ...(merged.length > 0 ? { merged } : {}) };

  return failed.some((r) => r.code === 3) ? act(error, hint, more) : fail(error, hint, more);
}
