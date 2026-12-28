/**
 * The branches a checkout may be on along a shell command, for the git guard (ADR 0029): only `&&` says that the
 * program before worked, so after anything else a switch of branch may or may not have happened.
 */
import type { Joined } from "./outbound.ts";

/** A branch a checkout may be on; null for none the guard can name (a detached HEAD). */
export type Branch = string | null;

type Branches = ReadonlySet<Branch>;

/** Where one step leaves the checkout: when it worked, when it failed, and anywhere while it ran. */
interface Outcome {
  worked: Branches;
  failed: Branches;
  during: Branches;
}

/** A group still open: how it is joined, where it started, and the outcome before it. */
interface Group {
  joined: Joined;
  at: Branches;
  before: Outcome;
}

const union = (...sets: Branches[]): Branches => new Set(sets.flatMap((set) => [...set]));

const all = (outcome: Outcome) => union(outcome.worked, outcome.failed, outcome.during);

/** Where the checkout may be when a step joined so to the last one starts. */
function startOf({ worked, failed, during }: Outcome, joined: Joined): Branches {
  if (joined === "&&") return worked;

  if (joined === "||") return failed;

  return joined === "|" ? during : union(worked, failed);
}

/** The outcome after a step that started `at` and came to `own`, with what the operator before it skips. */
function after(before: Outcome, joined: Joined, at: Branches, own: Outcome): Outcome {
  const during = union(at, all(own));

  // A pipe's programs run together, and its result says nothing of the ones before the last.
  if (joined === "|") return { worked: union(before.worked, during), failed: union(before.failed, during), during };

  return {
    worked: joined === "||" ? union(before.worked, own.worked) : own.worked,
    failed: joined === "&&" ? union(before.failed, own.failed) : own.failed,
    during,
  };
}

/** One checkout along a command. */
export class Checkout {
  /** The branches the command created. */
  readonly created = new Set<string>();
  #last: Outcome;
  readonly #groups: Group[];

  /** On `branch` until now, with the groups already open joined as `open` says. */
  constructor(branch: Branch, open: Joined[]) {
    const at = new Set([branch]);

    this.#last = { worked: at, failed: at, during: at };
    this.#groups = open.map((joined) => ({ joined, at, before: this.#last }));
  }

  /** The branches it may be on when a program joined so runs. */
  at(joined: Joined): Branches {
    return startOf(this.#last, joined);
  }

  /** Goes past a program: one that switches leaves it on `to` when it works; one that fails leaves it as it was. */
  run(joined: Joined, to?: Branch): void {
    const at = this.at(joined);
    const worked = to === undefined ? at : new Set([to]);

    this.#last = after(this.#last, joined, at, { worked, failed: at, during: at });
  }

  open(joined: Joined): void {
    const at = this.at(joined);

    this.#groups.push({ joined, at, before: this.#last });
    this.#last = { worked: at, failed: at, during: at };
  }

  /** Closes the last group; an optional one may have run any part of its body, or none. */
  close(optional: boolean): void {
    const group = this.#groups.pop();

    if (!group) return;

    const any = union(group.at, all(this.#last));

    this.#last = after(group.before, group.joined, group.at, optional ? { worked: any, failed: any, during: any } : this.#last);
  }
}
