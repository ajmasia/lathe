/** The labels lathe uses in a repo's tracker (#224): what `lth doctor` notes and `lth setup labels` creates. */
import type { Tracker } from "./contract.ts";
import { act, done, LthError, type Result } from "./output.ts";

/** The `type/*` labels that give a branch its type; an issue with any other gets `chore`. */
const BRANCH_TYPES = new Map([
  ["type/feature", "feat"],
  ["type/bug", "fix"],
  ["type/docs", "docs"],
]);

/** Trackers name labels without case: `Type/Bug` is the repo's `type/bug`. */
const has = (label: string, prefix: string) => label.toLowerCase().startsWith(prefix);

/** The branch type an issue's labels give: from its first `type/*`. */
export function branchType(labels: string[]): string {
  const label = labels.find((l) => has(l, "type/")) ?? "";

  return BRANCH_TYPES.get(label.toLowerCase()) ?? "chore";
}

/** The `area/*` labels among these, which tell overlapping tasks. */
export const areasOf = (labels: string[]): string[] => labels.filter((l) => has(l, "area/"));

/** What the repo lacks: each `type/*` lathe uses, by name, and whether it has any area (each repo names its own). */
function check(tracker: Tracker): { missing: string[]; areas: boolean } {
  const labels = tracker.labels();
  const known = new Set(labels.map((l) => l.toLowerCase()));

  return { missing: [...BRANCH_TYPES.keys()].filter((l) => !known.has(l)), areas: areasOf(labels).length > 0 };
}

const NO_AREAS = "no area/* label, so overlapping tasks are not warned about: create one per component in the tracker";

/** Doctor's note: it never fails, whatever the tracker does. */
export function labelsNote(trackerOf: () => Tracker): { name: string; ok: boolean; detail: string } {
  const name = "labels";
  let found;

  try {
    found = check(trackerOf());
  } catch (e) {
    const why = e instanceof LthError ? `${e.message}: ${e.hint}` : e instanceof Error ? e.message : String(e);

    return { name, ok: false, detail: `the tracker's labels cannot be read: ${why}` };
  }

  const lacks = [
    ...(found.missing.length > 0
      ? [`missing ${found.missing.join(", ")}, so their issues get chore branches: create them with lth setup labels --create`]
      : []),
    ...(found.areas ? [] : [NO_AREAS]),
  ];

  return { name, ok: lacks.length === 0, detail: lacks.join("; ") || "every type/* label lathe uses, and area/* labels" };
}

/**
 * `lth setup labels`: the labels lathe uses that the repo lacks, and with `create`, creates exactly those.
 * Labels publish no text, so there is no preview: the setup skill runs it on the user's OK.
 */
export function setupLabels(tracker: Tracker, create: boolean): Result {
  const { missing, areas } = check(tracker);
  const note = areas ? {} : { note: NO_AREAS };

  if (!create) return done({ tracker: tracker.name, missing, areas, ...note });

  const created: string[] = [];
  const byHand = () => `create them by hand in the tracker: ${missing.slice(created.length).join(", ")}`;

  if (missing.length > 0 && tracker.readOnly)
    return act(`${tracker.name} is read-only: it cannot create labels`, byHand(), { tracker: tracker.name, created, missing });

  for (const label of missing) {
    try {
      tracker.createLabel(label);
    } catch (e) {
      if (!(e instanceof LthError)) throw e;

      throw new LthError(`${label} was not created: ${e.message}`, `${e.hint}; or ${byHand()}`, e.code, {
        tracker: tracker.name,
        created,
        missing: missing.slice(created.length),
      });
    }

    created.push(label);
  }

  return done({ tracker: tracker.name, created, areas, ...note });
}
