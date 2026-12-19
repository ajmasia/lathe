import { getValue, readRepoConfig } from "./config.ts";
import { repoIdentity } from "./identity.ts";
import { LthError } from "./output.ts";

/** ADR 0023: `all` asks the user for everything; `policy` publishes what derives from an approval, then reports it. */
export type Approvals = "all" | "policy";

const SETTINGS: Approvals[] = ["all", "policy"];

const WHAT: Record<Approvals, string> = {
  all: "the user approves every publication",
  policy: "lathe posts a merged pull request's closing summary and installs from the base after a merge, then reports them",
};

/** Why `lth config [--user] set <key> <value>` cannot set approvals so, or nothing when it can. */
export function approvalsSetProblem(user: boolean, key: string, value: string): string | undefined {
  if (user && (key === "approvals" || key.startsWith("approvals.")))
    return "approvals is a repo setting only: one on this machine would never be read";

  if (key.startsWith("approvals.")) return `${key} would turn approvals into a map lathe cannot use: set approvals itself`;

  if (key !== "approvals" || SETTINGS.includes(value as Approvals)) return undefined;

  return `approvals is all or policy, not ${JSON.stringify(value)}`;
}

/** The repo's approval policy: `all` when unset; a value lathe cannot use is refused, never taken as either. */
export function approvals(cwd: string): Approvals {
  const value = getValue(readRepoConfig(repoIdentity(cwd).id), "approvals");

  if (value === undefined || value === null) return "all";

  if (typeof value === "string" && SETTINGS.includes(value as Approvals)) return value as Approvals;

  throw new LthError(`approvals is ${JSON.stringify(value)}, not all or policy`, "lth config set approvals all, or policy (ADR 0023)");
}

/** The setting and what it means, for `lth doctor`. */
export function describeApprovals(setting: Approvals): string {
  return `${setting}: ${WHAT[setting]}`;
}
