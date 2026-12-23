/** Which of a reviewer's findings lathe keeps: what an earlier finding became, and why a finding is dropped. */
import { quoteProblem, repoPath, squash } from "./inspect.ts";
import { EXCLUSIONS } from "./review-brief.ts";
import type { Finding } from "./review.ts";
import { blocks, rank } from "./review-rounds.ts";
import { deletedProblem } from "./review-verify.ts";

/**
 * What became of an earlier finding: "open" (technical, until a reviewer confirms a fix), "fixed: <why>",
 * "declined: <the author's reason>", or "for the user" (a decision, until the preview).
 */
export const OPEN = "open";

/** How far apart two quotes of the same text may be and still be the same code. */
export const NEAR_LINES = 5;
export const FOR_THE_USER = "for the user";
export const settled = (status: string) =>
  status.startsWith("fixed") ||
  status.startsWith("declined") ||
  status.startsWith(ANSWERED) ||
  status.startsWith(MERGED) ||
  status.startsWith(REFUTED);

/** A blocker the verifier proved false, kept with its reason from round to round (#187): settled, as a declined one is. */
export const REFUTED = "refuted";

/** Whether a finding's quote gives a place in the code: a file and a line. */
export function hasPlace(quote: unknown): boolean {
  const at = quote as { path?: unknown; line?: unknown } | null | undefined;

  return (
    typeof at === "object" &&
    at !== null &&
    typeof at.path === "string" &&
    at.path.trim() !== "" &&
    Number.isInteger(Number(at.line)) &&
    Number(at.line) >= 1
  );
}

/**
 * An earlier question with no place in the code, of either lens, that a new one with no place repeats: a title that
 * says the same, or the same scenario (#187). One still open is carried; one settled comes back only with a new
 * scenario, so it repeats it only when it says the same.
 */
export function nowhereRepeat(
  item: { title: string; scenario: string },
  earlier: (Finding & { status?: string })[],
): (Finding & { status?: string }) | undefined {
  const same = (e: Finding) => squash(item.scenario) !== "" && squash(e.scenario) === squash(item.scenario);

  return earlier.find(
    (e) =>
      e.kind === "question" &&
      e.quote.path === "" &&
      // A settled one: repeated with the same scenario, or with none and a title that says the same (C1-2).
      (e.status && settled(e.status)
        ? same(e) || (squash(item.scenario) === "" && sameTitle(e.title, item.title))
        : sameTitle(e.title, item.title) || same(e)),
  );
}

/** A carried finding the merge folded into the other lens's more severe one of the same defect (#190): settled. */
export const MERGED = "merged";

/**
 * Whether an earlier finding holds back a new one on its code: one the merge folded into the other lens's never does,
 * since its defect lives on there; a different defect raised on its line is the lens's own (C5-1).
 */
const holdsBack = (e: { status?: string; scenario?: string }, item: Record<string, unknown>) => {
  const said = squash(String(item.scenario ?? ""));

  // A refuted one holds back only itself, raised again as it was: another defect on its line is verified (S1-1).
  return !e.status?.startsWith(MERGED) && (!e.status?.startsWith(REFUTED) || said === "" || said === squash(String(e.scenario ?? "")));
};

/** A decision the user answered on a pull request's preview: settled, and never raised again without new evidence (#175). */
export const ANSWERED = "answered";

/** A decision or a question: the user's to answer, never the agent's to fix or decline. */
export const forUser = (f: { kind: string }) => f.kind !== "technical";

/** A decision already open for the task, as the reviewer is told of it. */
export type Raised = Pick<Finding, "id" | "title" | "quote" | "scenario">;

/**
 * Whether a finding's quote is on the same code as an earlier one: the same file and text, at about the same line
 * (lines shift a little as code is edited above them; a short line like `return out;` recurs, and is not the same code
 * far off). The id a reviewer names in `repeats` never stands for it (#186).
 */
export function sameCode(e: Pick<Finding, "quote">, item: Record<string, unknown>, checkout: string): boolean {
  const quote = item.quote as Finding["quote"] | undefined;

  if (!quote || typeof quote.path !== "string") return false;

  const path = quote.path === "" ? "" : repoPath(checkout, quote.path);

  return (
    e.quote.path === path &&
    // A deleted line is compared only with deleted lines: their lines count in another version (#188).
    (e.quote.deleted === true) === (quote.deleted === true) &&
    squash(e.quote.text) === squash(String(quote.text ?? "")) &&
    Math.abs(e.quote.line - Number(quote.line)) <= NEAR_LINES
  );
}

/** The open decision a decision raises again: only one it names in "repeats", on the same code; another is its own. */
export function raisedAgain(item: Record<string, unknown>, raised: Raised[], checkout: string): Raised | undefined {
  // Only a decision is carried: a defect that names one is still a defect to fix.
  if (!forUser(item as { kind: string })) return undefined;

  return raised.find((r) => r.id === item.repeats && sameCode(r, item, checkout));
}

/** The security exclusion a finding names, as the review says it: undefined when it names none that exists. */
export function exclusionOf(item: Record<string, unknown>): string | undefined {
  const n = Number(item.exclusion);

  return Number.isInteger(n) && n >= 1 && n <= EXCLUSIONS.length ? `security exclusion ${n}: ${EXCLUSIONS[n - 1]}` : undefined;
}

/**
 * The other lens's settled finding a finding repeats with no new scenario: one it names, or on the same code with the
 * same scenario. Another defect on that code is its own, and an answered decision holds back only a decision.
 */
export function otherLensRepeat(
  item: Record<string, unknown>,
  settledThere: (Finding & { status: string })[],
  checkout: string,
): string | undefined {
  const scenario = squash(String(item.scenario ?? ""));
  const asked = item.kind === "decision" || item.kind === "question";
  // Only on the same code and of the same kind (a decision or question is held back by one, a defect by a defect);
  // of those, the one it names, else one with its scenario, whatever else was settled there (#186, C1-1, C1-3).
  const there = settledThere.filter(
    (e) => holdsBack(e, item) && sameCode(e, item, checkout) && (forUser(e) === asked || namedAcross(e, item)),
  );
  const before = there.find((e) => e.id === item.repeats) ?? there.find((e) => scenario === "" || scenario === squash(e.scenario));

  if (!before || (scenario !== "" && scenario !== squash(before.scenario))) return undefined;

  return `it repeats ${before.id} with no new scenario`;
}

/**
 * Whether two findings of the two lenses tell of one defect (#190): the same kind, file and class (or, with no class,
 * titles that say the same), within five lines, and titles or scenarios that say the same. Two defects of one class
 * that close are told apart by what they say.
 */
export function oneDefect(o: Finding, f: Finding): boolean {
  return (
    o.kind === f.kind &&
    o.quote.path === f.quote.path &&
    (o.quote.deleted === true) === (f.quote.deleted === true) &&
    Math.abs(o.quote.line - f.quote.line) <= NEAR_LINES &&
    (o.class && f.class ? o.class === f.class : sameTitle(o.title, f.title)) &&
    sayTheSame(o, f)
  );
}

/**
 * Whether two findings of one class that close say the same defect: the same scenario, or the same quoted code with
 * titles that say the same. Titles alone are not enough: two lines building two queries share most words (C3-1).
 */
export function sayTheSame(o: Pick<Finding, "title" | "scenario" | "quote">, f: Pick<Finding, "title" | "scenario" | "quote">): boolean {
  if (squash(o.scenario) !== "" && squash(o.scenario) === squash(f.scenario)) return true;

  return squash(o.quote.text) === squash(f.quote.text) && sameTitle(o.title, f.title);
}

/**
 * What the other lens's open findings make of a new one: a blocker is linked to the other's blocker of the same
 * defect, both staying open (ADR 0027); a note or a decision goes into the other's finding of the same defect, at
 * least as severe (#176).
 */
export function againstOther(other: Finding[], f: Finding): { into?: Finding; link?: Finding } {
  if (blocks(f)) {
    const link = other.find((o) => blocks(o) && oneDefect(o, f));

    return link ? { link } : {};
  }

  const into = other.find((o) => sameDefect(o, f, blocks, rank));

  return into ? { into } : {};
}

/** Whether the other lens's finding `o` is the same defect as `f`, at least as severe, and blocking when `f` blocks (#176). */
export function sameDefect(o: Finding, f: Finding, blocks: (x: Finding) => boolean, rank: (x: Finding) => number): boolean {
  return oneDefect(o, f) && rank(o) <= rank(f) && (!blocks(f) || blocks(o));
}

/** Whether two titles name the same bug: half the words of the shorter, of four letters or more, in both. */
export function sameTitle(a: string, b: string): boolean {
  const words = (t: string) =>
    new Set(
      t
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 4),
    );
  const [x, y] = [words(a), words(b)];

  if (x.size === 0 || y.size === 0) return squash(a).toLowerCase() === squash(b).toLowerCase();

  return [...x].filter((w) => y.has(w)).length >= Math.min(x.size, y.size) / 2;
}

/**
 * Whether a finding of the other kind is the one a finding names in `repeats`: a question that names a defect (a blocker
 * lth turned into one, say) repeats it (C2-2); a defect that names an answered decision is still a defect (S1-1).
 */
const namedAcross = (e: Finding & { status: string }, item: Record<string, unknown>) =>
  e.id === item.repeats && !(!forUser(item as { kind: string }) && e.status.startsWith(ANSWERED));

/** Why lth drops a finding: no real quote, nothing to confirm it by, or an earlier one raised again with no new scenario. */
export function dropWhy(
  item: Record<string, unknown>,
  earlier: (Finding & { status: string })[],
  checkout: string,
  deleted?: Map<string, Map<number, string>>,
): string | undefined {
  // A quote of a line the change deletes is checked against the diff, every other against the file (#188).
  const quote = item.quote as { path?: unknown; line?: unknown; text?: unknown; deleted?: unknown } | undefined;
  const problem =
    quote?.deleted === true
      ? // One spelling per file, as for any quote: ./guard.ts and an absolute path inside the repo are guard.ts (S1-2).
        deletedProblem({ ...quote, path: typeof quote.path === "string" ? repoPath(checkout, quote.path) : undefined }, deleted)
      : quoteProblem(item.quote, checkout, { answer: "", commands: [] });

  if (problem) return problem;

  if (typeof item.confirm !== "string" || item.confirm.trim() === "") return "it says nothing about how to confirm it";

  const scenario = squash(String(item.scenario ?? ""));
  const asked = item.kind === "decision" || item.kind === "question";
  // A decision or a question is held back only by one, a defect only by a defect: never one by the other (S1-1, C1-1).
  // Only on the same code: the id named in `repeats` alone never drops a finding (#186).
  const matching = earlier.filter(
    (e) => holdsBack(e, item) && sameCode(e, item, checkout) && (forUser(e) === asked || namedAcross(e, item)),
  );
  // The one it names, whatever holds back the rest: a refuted one named with a new scenario comes back (C2-1).
  const named = earlier.find((e) => e.id === item.repeats && sameCode(e, item, checkout) && (forUser(e) === asked || namedAcross(e, item)));

  // A settled finding comes back only when the reviewer names it in "repeats", with a new scenario (a real
  // reviewer words a scenario anew each round, so wording alone cannot tell); naming one is enough, whatever
  // else was settled on that code. An open one is the same finding when its scenario is.
  if (named && settled(named.status) && scenario !== "" && scenario !== squash(named.scenario)) return undefined;

  // A decision the user answered holds back one asking the same thing: with another scenario, it reaches them (#186).
  const asksAnew = (e: Finding & { status: string }) =>
    asked && e.status.startsWith(ANSWERED) && scenario !== "" && scenario !== squash(e.scenario);
  const before =
    matching.find((e) => settled(e.status) && !asksAnew(e)) ??
    matching.find((e) => !settled(e.status) && (scenario === "" || scenario === squash(e.scenario)));

  if (!before) return undefined;

  return settled(before.status) ? `it repeats ${before.id} with no new scenario` : `the same as ${before.id}, still open`;
}
