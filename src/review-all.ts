/** `lth review <issue> --all`: the lenses a tier asks for, run at once on the same commit, each in its own lth (#176). */
import { spawnSync } from "node:child_process";
import type { Forge, Tracker } from "./contract.ts";
import { act, done, fail, type Result } from "./output.ts";
import { writeFileSync } from "node:fs";
import { taskOf } from "./inspect.ts";
import { type Finding, type Lens, LENSES, parseDeclined, readReview, reviewFile, reviewPlan, type SealedReview } from "./review.ts";
import { forUser, MERGED, sameDefect } from "./review-filter.ts";
import { blocks, rank } from "./review-rounds.ts";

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

/** The lenses' reviews sealed on the commit, in the lenses' order. */
const sealedOn = (dir: string, head: string): SealedReview[] =>
  LENSES.flatMap((l) => readReview(dir, l) ?? []).filter((r) => r.head === head);

/** Each two of the lenses' reviews, the earlier lens's first. */
const pairsOf = (reviews: SealedReview[]) => reviews.flatMap((a, i) => reviews.slice(i + 1).map((b) => [a, b] as const));

/**
 * Lenses run at once never see each other's findings: once they are sealed on the commit, two blockers of one defect
 * are linked, each naming the other, and both stay open (ADR 0027); of a note or a decision and another lens's
 * finding of the same defect, the less severe goes, naming the one kept; a tie keeps the carried one, then the
 * earlier lens's (C1-1, C2-2). The ids that went.
 */
export function mergeLenses(dir: string, head: string): string[] {
  const reviews = sealedOn(dir, head);
  const carried = new Set(reviews.flatMap((r) => r.earlier.map((e) => e.id)));
  const gone = new Set<string>();

  // One that goes: dropped when raised this round; settled as merged in its history when carried, so it is not
  // carried again (#190).
  const goes = (r: SealedReview, f: Finding, kept: Finding) => {
    const was = r.earlier.find((e) => e.id === f.id);
    const why = `the same defect as ${kept.id}, which the other lens raised`;

    if (was) was.status = `${MERGED}: ${why}`;

    r.dropped.push({ title: f.title, why, quote: f.quote });
    gone.add(f.id);
  };

  let linked = false;

  const link = (a: Finding, b: Finding) => {
    if (a.linked?.includes(b.id)) return;

    a.linked = [...(a.linked ?? []), b.id];
    linked = true;
  };

  // Two blockers are linked, never merged (ADR 0027). Otherwise the less severe goes, whether raised this round or
  // carried; a tie keeps the carried one, then the first lens's (C3-3, #190): a blocker always outranks a note.
  const merge = ([first, a]: [SealedReview, Finding], [second, b]: [SealedReview, Finding]) => {
    if (blocks(a) && blocks(b)) {
      link(a, b);
      link(b, a);

      return;
    }

    const keepFirst = rank(a) < rank(b) || (rank(a) === rank(b) && !(carried.has(b.id) && !carried.has(a.id)));

    if (keepFirst) goes(second, b, a);
    else goes(first, a, b);
  };

  for (const [first, second] of pairsOf(reviews)) {
    for (const b of second.findings) {
      // Every finding of the first lens of the same defect, the most severe first, so a note listed first never
      // hides the blocker after it (C4-1, #190).
      const matches = first.findings
        .filter((o) => !gone.has(o.id) && (sameDefect(o, b, blocks, rank) || sameDefect(b, o, blocks, rank)))
        .sort((x, y) => rank(x) - rank(y));

      for (const a of matches) {
        if (gone.has(b.id)) break;

        merge([first, a], [second, b]);
      }
    }
  }

  for (const r of reviews) {
    const before = r.findings.length;

    r.findings = r.findings.filter((f) => !gone.has(f.id));

    if (r.findings.length !== before || linked) writeFileSync(reviewFile(dir, r.lens), JSON.stringify(r, null, 2) + "\n", { mode: 0o600 });
  }

  return [...gone];
}

/** Each pair of linked blockers two lenses hold on the commit, the earlier lens's first: "C1-1 with S1-1" (ADR 0027). */
export function linkedPairs(dir: string, head: string): string[] {
  const pairs = new Set<string>();

  for (const [first, second] of pairsOf(sealedOn(dir, head)))
    for (const a of first.findings)
      for (const b of second.findings) if (a.linked?.includes(b.id) || b.linked?.includes(a.id)) pairs.add(`${a.id} with ${b.id}`);

  return [...pairs];
}

/** "; A, B wait for the user's decision" without the ids the merge took away; empty when none is left. */
function withoutMerged(waiting: string, merged: string[]): string {
  const m = /^; (.*) wait for the user's decision$/s.exec(waiting);

  if (!m) return waiting;

  const left = m[1]!.split(", ").filter((id) => !merged.includes(id));

  return left.length > 0 ? `; ${left.join(", ")} wait for the user's decision` : "";
}

/** The author's declines, each to the lens whose finding it is: C to code, S to security, U to ui. */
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

  // A decline its lens would refuse is refused here, before any lens runs and uses a round (#191).
  const reasons = parseDeclined(declined);
  const bare = Object.keys(reasons).filter((id) => reasons[id]!.trim() === "");

  if (bare.length > 0) return act(`declining ${bare.join(", ")} needs a reason`, `--declined "${bare[0]}=<why>"`);

  const theirs = Object.keys(reasons).filter((id) =>
    // The lens's own rule: only a technical finding may be declined, never a decision or a question (C1-1).
    LENSES.some((l) => readReview(dir, l)?.findings.some((f) => f.id === id && forUser(f))),
  );

  if (theirs.length > 0) {
    return act(
      `${theirs.join(", ")} is a decision: only the user answers it`,
      "leave it: the pull request's preview shows them to the user",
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
  const linked = linkedPairs(dir, head);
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
  // After the merge, each lens's answer names none of the notes and decisions it took away, in `ran` too (C1-1,
  // #180's C2-6, #190); blockers are never taken away (ADR 0027).
  const after = results.map((r) => {
    const review = readReview(dir, r.lens);
    const sealed = r.data as { findings?: Finding[]; waiting?: string[] } | undefined;
    // What the lens's answer holds: as its sealed review stands after the merge, its history with the carried ones
    // it settled included (C7-1), and only the decisions still waiting (C4-3).
    const data =
      (merged.length > 0 || linked.length > 0) && sealed?.findings
        ? {
            ...sealed,
            findings: review?.head === head ? review.findings : sealed.findings.filter((f) => !merged.includes(f.id)),
            ...(Array.isArray(sealed.waiting) ? { waiting: sealed.waiting.filter((id) => !merged.includes(id)) } : {}),
            ...(review?.head === head ? { earlier: review.earlier, dropped: review.dropped } : {}),
          }
        : r.data;

    if (r.ok || merged.length === 0) return { ...r, data };

    // An answer that only names decisions waiting: without those the merge took away, or a pass (C3-2).
    if (/^[^;]* wait for the user's decision$/.test(r.error ?? "")) {
      const left = withoutMerged(`; ${r.error}`, merged);

      return left ? { ...r, data, error: left.slice(2) } : { lens: r.lens, ok: true as const, code: 0 as const, data };
    }

    // Its blockers stay; the decisions that wait after them lose those the merge took away (C3-2).
    const [, said, waiting] = /^(.*?)((?:; [^;]* wait for the user's decision)?)$/s.exec(r.error ?? "")!;

    return { ...r, data, error: `${said}${withoutMerged(waiting ?? "", merged)}` };
  });
  const failed = after.filter((r) => !r.ok);
  const more = { ran: after, ...(merged.length > 0 ? { merged } : {}), ...(linked.length > 0 ? { linked } : {}) };

  if (failed.length === 0) return done({ head: data.head, ...more });

  // Linked blockers shown together: one fix may answer both (ADR 0027).
  const together = linked.length > 0 ? `; the same defect, raised by both lenses: ${linked.join(", ")}` : "";
  const error = failed.map((r) => r.error).join("; ") + together;
  const hint = failed.map((r) => r.hint).join("; ");

  return failed.some((r) => r.code === 3) ? act(error, hint, more) : fail(error, hint, more);
}
