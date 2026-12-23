import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter } from "./agent/adapter.ts";
import type { Forge, Tracker } from "./contract.ts";
import { git } from "./git.ts";
import { checkoutOf, diffOf, hashOf, quoteProblem, repoPath, specOf, specProblem, squash, taskOf, watchedRun } from "./inspect.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { changedFiles, changedFilesFrom, heldTier2, riskOf } from "./risk.ts";
import { answerObject, reason } from "./subagent.ts";
import { appendEvent, moveTask, readState, taskOfBranch, writeState, type TaskState } from "./task.ts";
import { repoIdentity } from "./identity.ts";
import { answeredQueued } from "./decisions.ts";
import {
  answeredDecisions,
  blocks,
  deliveredOf,
  stillBlocks,
  fixDiff,
  isNote,
  markOf,
  MAX_ROUNDS,
  roundOf,
  severityOf,
  type Severity,
  waysHint,
} from "./review-rounds.ts";

import { reviewPrompt } from "./review-brief.ts";
import {
  ANSWERED,
  dropWhy,
  exclusionOf,
  FOR_THE_USER,
  forUser,
  hasPlace,
  nowhereRepeat,
  OPEN,
  otherLensRepeat,
  type Raised,
  raisedAgain,
  REFUTED,
  againstOther,
  sameCode,
  settled,
} from "./review-filter.ts";
import { addedLines, deletedLines, introduced, verify } from "./review-verify.ts";

export { MAX_ROUNDS } from "./review-rounds.ts";
export { reviewPrompt } from "./review-brief.ts";

/** The review's lenses (ADR 0013): defects in the code, and in its security. */
export const LENSES = ["code", "security"] as const;

export type Lens = (typeof LENSES)[number];

export const isLens = (s: string): s is Lens => (LENSES as readonly string[]).includes(s);

/**
 * The lenses each risk tier asks for (#137), computed and never chosen: none for documentation only,
 * code for tier 1, code and security for tier 2. The judge runs whatever the tier.
 */
export const TIER_LENSES: Record<0 | 1 | 2, readonly Lens[]> = { 0: [], 1: ["code"], 2: ["code", "security"] };

/**
 * The tier a task's change estimates from this checkout's history, why, and the lenses it asks for, under the
 * sensitive paths the task is held to. Only an estimate to guide the build: `lth pr create` takes the tier from
 * the files the forge says the pull request changes.
 */
export function tierOf(checkout: string, task: TaskState): { tier: 0 | 1 | 2; why: string; lenses: readonly Lens[] } {
  const { tier, why } = riskOf(changedFiles(checkout, task.base), heldTier2(task, checkout).globs);

  return { tier, why, lenses: TIER_LENSES[tier] };
}

/**
 * The lenses `lth review` and `lth work report` ask for, as the pull request's gate will (C10-1): the tier's when
 * the forge names its base, else both, since the gate lowers no lens without it. Whether the forge can list the
 * files is known only once pushed.
 */
export function lensPlan(
  forge: Forge | undefined,
  checkout: string,
  task: TaskState,
): { tier: 0 | 1 | 2; why: string; lenses: readonly Lens[]; fetch?: string } {
  const estimate = tierOf(checkout, task);
  let fetch: string | undefined;
  const named = (() => {
    try {
      return reviewBase(forge, checkout, task).forge;
    } catch (e) {
      // The forge's base is not here: the lenses refuse until it is fetched (C14-1).
      if (e instanceof LthError && e.hint.startsWith("fetch ")) fetch = e.hint.replace(/, then run it again$/, "");

      return false;
    }
  })();

  if (named) return estimate;

  if (fetch) return { ...estimate, fetch };

  if (estimate.lenses.length === LENSES.length) return estimate;

  return {
    ...estimate,
    why: `${estimate.why}; the forge did not say its base, so the pull request's gate asks for every lens`,
    lenses: LENSES,
  };
}

/** What `lth review` and `lth work report` say of their tier: it guides the build, the pull request's gate decides. */
export const ESTIMATE =
  "an estimate from this checkout's history, to guide the build: lth pr create takes the tier from the files the forge says the pull request changes";

/** How each lens a tier asks for is said in a hint: the commands, or that none is needed. */
export const lensCommands = (issue: string, lenses: readonly Lens[]) =>
  lenses.length > 0 ? lenses.map((l) => `lth review ${issue} --lens ${l}`).join(", ") : "no lens (documentation only)";

/** How a review says its diff came from this checkout's base, not the forge's. */
export const ESTIMATED_BASE = "this checkout's base: the forge could not say its base, so this diff is an estimate";

export interface Finding {
  /** `<lens letter><round>-<n>`, as in C1-2: stable, so later rounds can name it. */
  id: string;
  title: string;
  severity: Severity;
  /** A technical blocker is fixed by the agent; any other technical finding and a question are notes; decisions (product, scope) go to the user. */
  kind: "technical" | "decision" | "question";
  quote: { path: string; line: number; text: string; deleted?: boolean };
  /** How to confirm it is real. */
  confirm: string;
  /** What goes wrong, concretely. */
  scenario: string;
  /** An earlier finding this one raises again, with a new scenario. */
  repeats?: string;
  /** On lines the change does not add: a note, never a blocker (#176). */
  older?: boolean;
  /** What the verifier said of it, when it was a blocker (#176). */
  verified?: string;
  /** Its bug class, a short kebab-case name the reviewer gives (#175). */
  class?: string;
  /** An earlier finding of the same file, class and title: lathe marks it, whatever the reviewer said (#175). */
  repeat?: string;
  /** The other lens's blockers of the same defect: both stay open, never merged (ADR 0027). */
  linked?: string[];
}

/** One lens's review as lth writes it in the task's folder, sealed with the commit it reviewed. */
export interface SealedReview {
  lens: Lens;
  head: string;
  round: number;
  /** Every round of this lens so far, clean ones and those before an unblock included: ids never repeat. */
  seq: number;
  at: string;
  /** The criteria and agreement it was reviewed against, as a hash. */
  spec: string;
  findings: Finding[];
  /** Findings lth dropped, and why: a quote that is not in the code, or a repeat with no new scenario. */
  dropped: { title: string; why: string; quote?: unknown }[];
  /** Blockers the verifier proved false, each with its reason (#176). */
  refuted?: (Finding & { why: string })[];
  /** Every finding of the earlier rounds, with what became of it. */
  earlier: (Finding & { status: string })[];
  newIgnored?: string[];
  /** What the reviewer's own run left in the checkout and lth removed. */
  removed?: string[];
  /** What the user had said to the task when it ran: an answer since lets the lens run again on the same commit. */
  mark?: number;
  /** The files of the diff it was shown, for whoever reads the review. */
  files?: string[];
  /** The commit its diff came from, where the branch left it (the diff's start), and whether the forge named it or it is the local estimate. */
  base?: { commit: string; point?: string; from: string };
}

export const reviewFile = (dir: string, lens: Lens) => join(dir, `review-${lens}.json`);

/**
 * The blockers the user chose to deliver and lth's repeats of them, down the chain across both lenses' findings and
 * `more` (a round's own, not sealed yet): a repeat marked against the other lens's repeat is one too (C3-1).
 */
export function deliveredInTask(dir: string, more: { id: string; repeat?: string }[] = []): Set<string> {
  const sealed = LENSES.flatMap((lens) => {
    const r = readReview(dir, lens);

    return r ? [...r.earlier, ...r.findings] : [];
  });

  return deliveredOf(dir, [...sealed, ...more]);
}

export function readReview(dir: string, lens: Lens): SealedReview | undefined {
  if (!existsSync(reviewFile(dir, lens))) return undefined;

  try {
    return JSON.parse(readFileSync(reviewFile(dir, lens), "utf8")) as SealedReview;
  } catch {
    throw new LthError(`${reviewFile(dir, lens)} is not valid JSON`, "only lth writes it: review again");
  }
}

/** `--declined "C1-2=why; S1-1=why"`: the author's answer to earlier findings, by id. */
export function parseDeclined(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};

  // A new entry starts only where an id does, so a reason may hold a semicolon.
  for (const part of (text ?? "").split(/;\s*(?=[A-Za-z]\d+-\d+\s*(?:=|;|$))/)) {
    const at = part.indexOf("=");

    // An id with no reason is kept with an empty one, so the review refuses it instead of ignoring it.
    if (at > 0) out[part.slice(0, at).trim()] = part.slice(at + 1).trim();
    else if (part.trim() !== "") out[part.trim()] = "";
  }

  return out;
}

/**
 * `lth review <issue>`: the change's tier, why, and the lenses it asks for, each with where its review
 * stands on HEAD; runs none. A lens the tier does not ask for may still be run, and no gate needs it.
 */
export function reviewPlan(tracker: Tracker, issue: string, cwd: string, forge?: Forge): Result {
  const { dir, task } = taskOf(cwd, issue);
  const checkout = checkoutOf(cwd, task, "lth review");
  const head = git(checkout, "rev-parse", "HEAD").out;
  const spec = hashOf(specOf(tracker.fetchIssue(issue), tracker.viewer()));
  const { tier, why, lenses, fetch } = lensPlan(forge, checkout, task);

  // A blocker the user chose to deliver is a note here too, as at the gate.

  const standing = (lens: Lens) => {
    const sealed = readReview(dir, lens);

    if (!sealed) return "not run";

    // As the gate: another commit, or criteria and agreement changed since, ask for the lens again.
    if (sealed.head !== head || sealed.spec !== spec) return "stale";

    // Only a blocker is to fix: a should-fix, a nit or a question is a note, and the lens passed (ADR 0025, C1-1).
    const known = deliveredInTask(dir);

    if (sealed.findings.some((f) => stillBlocks(f, known))) return "blockers to fix";

    // Read from this checkout's base: the gate, which reads the forge's, may ask for it again (C8-2).
    return sealed.base?.from === "the forge" ? "passed" : "passed on an estimated base";
  };

  const reviews = lenses.map((lens) => ({ lens, review: standing(lens) }));
  const toRun = reviews.filter((r) => !r.review.startsWith("passed")).map((r) => r.lens);
  const estimated = reviews.filter((r) => r.review === "passed on an estimated base").map((r) => r.lens);
  const caveat =
    (estimated.length > 0
      ? `; ${estimated.join(" and ")} read an estimated base: once pushed, run it again if lth pr create asks for it`
      : "") +
    (lenses.length < LENSES.length ? "; if the forge cannot list the pull request's files, lth pr create asks for every lens" : "");

  return done({
    tier,
    why,
    estimate: ESTIMATE,
    lenses,
    reviews,
    head,
    next: fetch
      ? `${fetch} first: the forge's base is not here, and the lenses read from it`
      : toRun.length > 0
        ? `${lensCommands(issue, toRun)}; once they pass on the same commit, lth judge ${issue}${caveat}`
        : `no lens to run: lth judge ${issue} on this commit${caveat}`,
  });
}

/**
 * The base the pull request has, or will open against, as the gate takes it: its open pull request's, a merged
 * parent task's own (only when the base is a task's branch, as `stackedOn`: C13-1), else the task's.
 */
function prBaseOf(forge: Forge | undefined, checkout: string, task: TaskState): string {
  try {
    const pull = forge?.pullRequest(task.branch);

    if (pull?.state === "open") return pull.base;

    if (!taskOfBranch(repoIdentity(checkout).id, task.base)) return task.base;

    const parent = forge?.pullRequest(task.base);

    return parent?.state === "merged" ? parent.base : task.base;
  } catch {
    return task.base;
  }
}

/**
 * The commit the lenses diff from, as the pull request's gate counts the change (S7-1): the base's last commit
 * as the forge has it, by its full id, asked with HEAD or, before a push, with the local base's commit, which
 * the forge knows only when it is its own. With no forge answer, or that commit not here, the local base: an
 * estimate, and said so.
 */
export function reviewBase(forge: Forge | undefined, checkout: string, task: TaskState): { commit: string; forge: boolean } {
  const head = git(checkout, "rev-parse", "HEAD").out;
  const base = prBaseOf(forge, checkout, task);
  let sha: string | undefined;

  const local = [`origin/${base}`, base].find((b) => git(checkout, "rev-parse", "--verify", "--quiet", b).ok);
  const localSha = local ? git(checkout, "rev-parse", `${local}^{commit}`).out : undefined;

  try {
    sha = forge?.compare(base, head)?.baseSha ?? (localSha ? forge?.compare(base, localSha)?.baseSha : undefined);
  } catch {
    sha = undefined;
  }

  if (sha && /^[0-9a-f]{40,64}$/.test(sha)) {
    if (git(checkout, "cat-file", "-e", `${sha}^{commit}`).ok) return { commit: sha, forge: true };

    // The forge named its base, and only a fetch is missing: no estimate the gate would refuse (C14-1).
    throw new LthError(`the forge's ${base} is at ${sha.slice(0, 7)}, which is not here`, `fetch ${base}, then run it again`, 3);
  }

  if (!localSha) throw new LthError(`the base ${base} is not here`, "fetch it, then run it again");

  return { commit: localSha, forge: false };
}

/** `lth review <issue> --lens <lens>`: one round of one lens, its findings sealed with HEAD in the task's folder. */
export function reviewTask(
  tracker: Tracker,
  adapter: AgentAdapter,
  issue: string,
  lens: Lens,
  cwd: string,
  declined: Record<string, string> = {},
  env: NodeJS.ProcessEnv = process.env,
  forge?: Forge,
): Result {
  const { dir, task } = taskOf(cwd, issue);

  if (!["building", "built", "delivering"].includes(task.state)) {
    return act(
      `the task is ${task.state}: the review runs on a task being built or built`,
      task.state === "blocked" ? "it was handed to the user: they unblock it with lth work move" : `lth resume ${issue}`,
    );
  }

  const checkout = checkoutOf(cwd, task, "lth review");
  const seq = (readReview(taskOf(cwd, issue).dir, lens)?.seq ?? 0) + 1;
  const head = git(checkout, "rev-parse", "HEAD").out;
  const spec = specOf(tracker.fetchIssue(issue), tracker.viewer());
  const unusable = specProblem(spec, issue);

  if (unusable) return unusable;

  const previous = readReview(dir, lens);
  const unknown = Object.keys(declined).filter((id) => !previous?.findings.some((f) => f.id === id));

  if (unknown.length > 0)
    return act(`no finding ${unknown.join(", ")} in the last ${lens} round`, "decline findings by the ids the last round gave");

  // Only a defect can be declined, and only with a reason: a decision is the user's alone, in the preview.
  const theirs = Object.keys(declined).filter((id) => {
    const f = previous?.findings.find((g) => g.id === id);

    return f !== undefined && forUser(f);
  });

  if (theirs.length > 0) {
    return act(`${theirs.join(", ")} is a decision: only the user answers it`, "leave it: the pull request's preview shows it to them");
  }

  const bare = Object.keys(declined).filter((id) => declined[id]!.trim() === "");

  if (bare.length > 0) return act(`declining ${bare.join(", ")} needs a reason`, `--declined "${bare[0]}=<why>"`);

  // Each earlier finding once: one carried over from round to round is in both lists.
  const earlierFindings = [...(previous?.earlier ?? []), ...(previous?.findings ?? [])].filter(
    (f, i, all) => all.findIndex((g) => g.id === f.id) === i,
  );
  // A settled finding stays so; the last round's open ones are open, declined now by the author, or answered by the user.
  const answered = answeredDecisions(dir);
  const queued = answeredQueued(dir);
  const earlier = earlierFindings.map((f) => {
    const was = previous?.earlier.find((e) => e.id === f.id)?.status;

    if (declined[f.id]) return { ...f, status: `declined: ${declined[f.id]}` };

    if (forUser(f) && answered.has(f.id)) return { ...f, status: `${ANSWERED}: by the user, on the pull request's preview` };

    if (was && settled(was)) return { ...f, status: was };

    return { ...f, status: forUser(f) ? FOR_THE_USER : OPEN };
  });
  // The decisions open for the task, this lens's and the other's, so neither raises one again as new.
  const raised: Raised[] = [
    ...earlier.filter((f) => forUser(f) && f.status === FOR_THE_USER),
    ...LENSES.filter((l) => l !== lens).flatMap((l) => readReview(dir, l)?.findings.filter((f) => forUser(f) && !answered.has(f.id)) ?? []),
  ].map(({ id, title, quote, scenario }) => ({ id, title, quote, scenario }));
  // The diff the reviewer is shown, and its files, from the forge's base commit: sealed with its review (S7-1).
  const from = reviewBase(forge, checkout, task);
  const shown = changedFilesFrom(checkout, from.commit);

  // Nothing new since this lens looked at this commit: no decline, no answer, the same criteria
  // and the same base (ADR 0025).
  const mark = markOf(dir);
  const declines = Object.keys(declined).length;

  if (
    previous &&
    previous.head === head &&
    previous.mark === mark &&
    declines === 0 &&
    previous.spec === hashOf(spec) &&
    previous.base?.commit === from.commit &&
    previous.base?.from === (from.forge ? "the forge" : ESTIMATED_BASE)
  ) {
    return act(
      `the ${lens} lens already reviewed this commit, and nothing came since: no commit, decline or answer`,
      `commit a fix, decline a finding with --declined "<id>=<why>", or wait for the user's answer`,
    );
  }

  const round = roundOf(task, head, mark, declines);
  // Past the third round a round only checks new commits (ADR 0025): each lens reads what changed since it last
  // looked, so no commit goes unseen by any lens (C1-2, S1-1); when git cannot say, the whole change.
  const since = round > MAX_ROUNDS && previous !== undefined ? previous.head : undefined;
  // The other lens's findings, so what the user answered or the author declined there is decided here too (#175).
  const others = LENSES.filter((l) => l !== lens).flatMap((l) => {
    const r = readReview(dir, l);
    const all: (Finding & { status?: string })[] = [...(r?.earlier ?? []), ...(r?.findings ?? [])];

    return all.filter((f, i) => all.findIndex((g) => g.id === f.id) === i);
  });
  // Of those, what is settled: a repeat of one, with no new scenario, is dropped here too (C2-1).
  // The other lens's findings as they stand now: one the user answered is settled (C1-1).
  const othersNow = others.map((f) =>
    forUser(f) && answered.has(f.id) ? { ...f, status: `${ANSWERED}: by the user, on the pull request's preview` } : f,
  );
  const othersSettled = othersNow.filter((f): f is Finding & { status: string } => typeof f.status === "string" && settled(f.status));
  // The blockers the user chose to deliver, and lth's repeats of them, as the round starts: a repeat is marked against them first.
  const deliveredBefore = deliveredInTask(dir, earlier);
  // What the reviewer and each blocker's verifier both read (#176); a deleted line is checked against the same diff.
  const fix = since && fixDiff(checkout, since);
  const shared = {
    criteria: spec.criteria.map((text, i) => ({ n: i + 1, text })),
    agreement: spec.agreement,
    diff: fix || diffOf(checkout, task.base, from.commit),
  };

  // An empty diff is nothing to review: the reviewer would pass a change it never saw (#180).
  if (shared.diff.trim() === "")
    return act(
      "the change's diff is empty: nothing to review against the base",
      `look at what the branch holds against its base (git log ${task.base}..HEAD), then review it again`,
    );

  const input = JSON.stringify({
    kind: "review",
    lens,
    ...shared,
    // What is decided, so no lens reopens it without new evidence (#175).
    decided: {
      answered: [
        ...earlier.filter((f) => f.status.startsWith(ANSWERED)).map(({ id, title, scenario }) => ({ id, title, scenario })),
        ...others.filter((f) => forUser(f) && answered.has(f.id)).map(({ id, title, scenario }) => ({ id, title, scenario })),
        // What the user decided: the proposal they accepted, or their own answer, never a proposal they turned down.
        ...queued.map(({ id, doubt, proposal, by, answer }) => ({
          id,
          doubt,
          answer: by === "send" ? (answer ?? "the user's own, not the proposal") : proposal,
        })),
      ],
      declined: [...earlier, ...others]
        .filter((f) => f.status?.startsWith("declined"))
        .map(({ id, title, scenario, status }) => ({ id, title, scenario, why: status!.slice("declined: ".length) })),
      // What a verifier proved false (#187).
      refuted: [...earlier, ...others]
        .filter((f) => f.status?.startsWith(REFUTED))
        .map(({ id, title, scenario, status }) => ({ id, title, scenario, why: status!.slice(`${REFUTED}: `.length) })),
    },
    earlier: earlier.map(({ id, title, quote, scenario, status, class: c }) => ({
      id,
      title,
      quote,
      scenario,
      status,
      ...(c ? { class: c } : {}),
    })),
    raised,
  });
  // How long the round takes, the verifier's runs included, for lth metrics (#178).
  const started = Date.now();
  const watched = watchedRun(adapter, checkout, head, { what: "review", system: reviewPrompt(lens), input, tests: [] }, env);

  if (watched.removed.length > 0) appendEvent(dir, { event: "review-removed", lens, what: watched.removed, round });

  // The state is read again before it is written: the run may have taken minutes, and the other lens,
  // the judge or the user may have moved the task meanwhile (blocked it, say).
  // The task's round, every lens's together and never reset (ADR 0025).
  // Another lens may have ended a later round meanwhile: the count never goes back (#180).
  const save = () => {
    const now = readState(dir) ?? task;
    const later = now.reviewRound !== undefined && now.reviewRound.n > round;

    writeState(dir, { ...now, ...(later ? {} : { reviewRound: { n: round, head, mark } }), updatedAt: new Date().toISOString() });
  };

  // Parked: blocked for the user to choose the way on. Blocked by the judge meanwhile: it is not blocked twice.
  const park = (open: string[]) => {
    appendEvent(dir, { event: "parked", lens, round, open });

    if (readState(dir)?.state !== "blocked") moveTask(dir, "blocked");
  };

  if (watched.changed) {
    appendEvent(dir, { event: "review-wrote", lens, what: watched.changed, round });
    save();

    if (round >= MAX_ROUNDS) {
      park([]);

      return act(
        `the ${lens} reviewer changed the checkout (${watched.changed}) in round ${round}: its review is thrown away, and the task is parked for the user`,
        `show the user what changed (git status, git log), and put it back with them; ${waysHint(dir, issue, task.state)}`,
      );
    }

    return act(
      `the ${lens} reviewer changed the checkout (${watched.changed}), so its review is thrown away (round ${round} of ${MAX_ROUNDS})`,
      `look at what changed with the user (git status, git log), put it back, then lth review ${issue} --lens ${lens}`,
    );
  }

  let items: Record<string, unknown>[];
  let resolved: Record<string, unknown>[];

  try {
    if (watched.failed !== undefined) throw watched.failed;

    const answer = answerObject(watched.run.answer);

    if (!Array.isArray(answer.findings)) throw new Error("its answer has no findings list");

    items = answer.findings as Record<string, unknown>[];
    resolved = Array.isArray(answer.resolved) ? (answer.resolved as Record<string, unknown>[]) : [];
  } catch (e) {
    appendEvent(dir, { event: "review-failed", lens, error: reason(e) });

    return act(`the ${lens} review could not run (${reason(e)})`, `run it again: lth review ${issue} --lens ${lens}`);
  }

  const findings: Finding[] = [];
  const dropped: SealedReview["dropped"] = [];

  const bySeverity = (i: Record<string, unknown>) => ({ blocker: 0, "should-fix": 1, nit: 2 })[severityOf(i.severity)];

  // The lines the change adds, and what the other lens holds open, for each finding below (#176).
  const [added, deleted] = [addedLines(checkout, from.commit), deletedLines(checkout, from.commit, fix ? since : undefined)];
  // Only the other lens's review of this commit: one of another commit may be stale (S1-3).
  const otherOpen = LENSES.filter((l) => l !== lens).flatMap((l) => {
    const r = readReview(dir, l);

    return r && r.head === head ? r.findings : [];
  });

  for (let item of [...items].sort((a, b) => bySeverity(a) - bySeverity(b))) {
    const title = String(item.title ?? "(no title)");

    // A blocker with no place in the code, or no scenario, is a question for the user, never a fix (#176).
    if (item.kind !== "decision" && item.kind !== "question" && severityOf(item.severity) === "blocker") {
      if (!hasPlace(item.quote)) {
        // One raised before: carried while open, back after an answer only with a new scenario (#187).
        const before = nowhereRepeat({ title, scenario: String(item.scenario ?? "") }, [...earlier, ...othersNow]);

        if (before) {
          dropped.push({ title, why: `already raised as ${before.id}: carried` });
          continue;
        }

        findings.push({
          id: `${lens[0]!.toUpperCase()}${seq}-${findings.length + 1}`,
          title,
          severity: "blocker",
          kind: "question",
          quote: { path: "", line: 0, text: "" },
          confirm: String(item.confirm ?? ""),
          scenario: String(item.scenario ?? ""),
        });
        continue;
      }

      if (squash(String(item.scenario ?? "")) === "") item = { ...item, kind: "question" };
    }

    const again = raisedAgain(item, raised, checkout);

    // An open decision raised again keeps its id: carried below in its own lens, not new here.
    if (again) {
      dropped.push({ title, why: `already raised as ${again.id}: carried` });
      continue;
    }

    const excluded = lens === "security" ? exclusionOf(item) : undefined;

    // A finding the reviewer matched to one of the security lens's exclusions is set aside, naming it (#175).
    if (excluded) {
      dropped.push({ title, why: excluded, ...(item.quote !== undefined ? { quote: item.quote } : {}) });
      continue;
    }

    const decidedBefore = queued.find((q) => q.id === item.repeats);

    // A decision the user answered is not raised again as one with nothing new; with a scenario, it reaches them (#186).
    if (decidedBefore && forUser(item as { kind: string }) && squash(String(item.scenario ?? "")) === "") {
      dropped.push({ title, why: `it repeats ${decidedBefore.id}, which the user answered` });
      continue;
    }

    const why = dropWhy(item, earlier, checkout, deleted) ?? otherLensRepeat(item, othersSettled, checkout);

    if (why) {
      dropped.push({ title, why, ...(item.quote !== undefined ? { quote: item.quote } : {}) });
      continue;
    }

    const quote = item.quote as Finding["quote"];
    const path = repoPath(checkout, quote.path)!;
    const bugClass = typeof item.class === "string" && item.class.trim() ? item.class.trim().toLowerCase() : undefined;
    // An earlier finding of either lens on the same code, of the same class (#186): never one elsewhere in the file.
    // One the user delivered first, then this lens's latest, then the other's, so a repeat of a delivered blocker
    // is marked against it (C1-2, C2-1).
    const match = (e: Finding) => e.class === bugClass && sameCode(e, item, checkout);
    const repeat = bugClass
      ? ([...earlier, ...others].findLast((e) => match(e) && deliveredBefore.has(e.id)) ??
        earlier.findLast(match) ??
        others.findLast(match))
      : undefined;
    const f: Finding = {
      id: `${lens[0]!.toUpperCase()}${seq}-${findings.length + 1}`,
      title,
      severity: severityOf(item.severity),
      kind: item.kind === "decision" || item.kind === "question" ? item.kind : "technical",
      quote: { ...quote, path },
      confirm: String(item.confirm),
      scenario: String(item.scenario ?? ""),
      ...(typeof item.repeats === "string" && item.repeats ? { repeats: item.repeats } : {}),
      ...(bugClass ? { class: bugClass } : {}),
      ...(repeat ? { repeat: repeat.id } : {}),
      // Older than the change: a note, never a blocker (#176).
      ...(introduced(checkout, added, { ...quote, path }) ? {} : { older: true }),
    };
    // The same defect the other lens holds: a note or a decision goes into it (#176); a blocker is linked to it,
    // never dropped (ADR 0027).
    const other = againstOther(otherOpen, f);

    if (other.into) {
      dropped.push({ title, why: `the same defect as ${other.into.id}, which the other lens raised`, quote: item.quote });
      continue;
    }

    findings.push(other.link ? { ...f, linked: [other.link.id] } : f);
  }

  // Each new blocker is verified apart, by a reviewer told to prove it false: only a confirmed one blocks, a
  // refuted one is listed with its reason, an unproven one is a question (#176). A verifier that cannot answer
  // fails the review: nothing is let through unverified.
  const refuted: (Finding & { why: string })[] = [];

  for (const f of findings.filter(blocks)) {
    const v = verify(
      adapter,
      checkout,
      head,
      { lens, ...shared, finding: { title: f.title, quote: f.quote, confirm: f.confirm, scenario: f.scenario } },
      env,
    );

    if ("failed" in v) {
      appendEvent(dir, { event: "review-failed", lens, error: `verifying ${f.id}: ${v.failed}` });

      return act(`the ${lens} review could not verify ${f.id} (${v.failed})`, `run it again: lth review ${issue} --lens ${lens}`);
    }

    if (v.verdict === "confirmed") f.verified = v.why;
    else if (v.verdict === "unproven") Object.assign(f, { kind: "question", verified: `unproven: ${v.why}` });
    else {
      findings.splice(findings.indexOf(f), 1);
      refuted.push({ ...f, why: v.why });
      // Kept, with its reason, from round to round: the preview and later reviewers see it (#187).
      earlier.push({ ...f, status: `${REFUTED}: ${v.why}` });
    }
  }

  // An open finding is fixed only when this reviewer says so, quoting the code that fixes it.
  for (const e of earlier) {
    if (e.status !== OPEN) continue;

    const said = resolved.find((r) => r.id === e.id && r.fixed === true);

    if (said && !quoteProblem(said.quote, checkout, { answer: "", commands: [] })) {
      e.status = `fixed: ${typeof said.why === "string" && said.why ? said.why : "the reviewer confirmed it"}`;
    }
  }

  // What is not settled stays in this round's findings, whatever the reviewer said: an open defect to
  // fix, and a decision until the user's OK on the preview.
  for (const e of earlier) {
    if (settled(e.status) || findings.some((f) => f.id === e.id)) continue;

    const carried: Finding & { status?: string } = { ...e };

    delete carried.status;
    findings.push(carried);
  }

  const sealed: SealedReview = {
    lens,
    head,
    round,
    seq,
    mark,
    at: new Date().toISOString(),
    spec: hashOf(spec),
    findings,
    dropped,
    ...(refuted.length > 0 ? { refuted } : {}),
    earlier,
    ...(watched.newIgnored.length > 0 ? { newIgnored: watched.newIgnored } : {}),
    ...(watched.removed.length > 0 ? { removed: watched.removed } : {}),
    files: shown,
    base: {
      commit: from.commit,
      point: git(checkout, "merge-base", "HEAD", from.commit).out,
      from: from.forge ? "the forge" : ESTIMATED_BASE,
    },
  };
  // Only a blocker is to fix (ADR 0025); every other technical finding, and a question, is a note for the user.
  // A blocker the user chose to deliver, or its repeat, is a note now: it never parks the task again (#180).
  const delivered = deliveredInTask(dir, [...earlier, ...findings]);
  const technical = findings.filter((f) => stillBlocks(f, delivered));
  const notes = findings.filter(isNote);
  const decisions = findings.filter((f) => f.kind === "decision");
  // Every answer names the decisions that wait for the user, new or carried, this lens's and then the other's,
  // whatever else the round found.
  const waiting = [
    ...decisions.map((f) => f.id),
    ...LENSES.filter((l) => l !== lens).flatMap(
      (l) =>
        readReview(dir, l)
          ?.findings.filter((f) => f.kind === "decision")
          .map((f) => f.id) ?? [],
    ),
  ];
  const andWaiting = waiting.length > 0 ? `; ${waiting.join(", ")} wait for the user's decision` : "";

  writeFileSync(reviewFile(dir, lens), JSON.stringify(sealed, null, 2) + "\n", { mode: 0o600 });

  // A round counts whatever it found, and nothing starts the count again.
  save();
  appendEvent(dir, {
    event: "reviewed",
    lens,
    head,
    round,
    technical: technical.map((f) => f.id),
    notes: notes.map((f) => f.id),
    decisions: decisions.map((f) => f.id),
    // The verifier's refutals of this round: the sealed review keeps only the last round's (#178).
    refuted: refuted.map(({ id, why }) => ({ id, why })),
    seconds: Math.round((Date.now() - started) / 1000),
  });

  if (technical.length > 0 && round >= MAX_ROUNDS) {
    park(technical.map((f) => f.id));

    return act(
      `after ${round} rounds, the blockers ${technical.map((f) => f.id).join(", ")} are still open: the task is parked for the user${andWaiting}`,
      waysHint(dir, issue, task.state),
      sealed,
    );
  }

  if (technical.length > 0) {
    return act(
      `${technical.length} ${lens} blockers to fix (round ${round} of ${MAX_ROUNDS}): ${technical.map((f) => `${f.id} ${f.title}`).join("; ")}${andWaiting}`,
      `fix each with a test, commit, then lth review ${issue} --lens ${lens}; one you disagree with: --declined "<id>=<why>"; a commit makes the other lens stale too: review it again; once the lenses lth review ${issue} names pass, lth judge ${issue} on that commit`,
      sealed,
    );
  }

  // A round whose decisions were all raised before is clean: they already wait for the user.
  const fresh = decisions.filter((f) => !earlier.some((e) => e.id === f.id));

  if (fresh.length > 0) {
    return act(
      `${waiting.join(", ")} wait for the user's decision`,
      "they go to the user: the pull request's preview shows them, and the user's OK on it is their answer",
      sealed,
    );
  }

  return done(waiting.length > 0 ? { ...sealed, waiting } : sealed);
}
