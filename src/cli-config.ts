/** `lth config`: a repo's settings, this machine's own, and those a team shares. */
import type { Document } from "yaml";
import { approvalsSetProblem } from "./approvals.ts";
import { forgeHere } from "./cli-work.ts";
import { compactSetProblem } from "./compact.ts";
import { getValue, readRepoConfig, readUserConfig, recordEvent, setValue, updateRepoConfig, updateUserConfig } from "./config.ts";
import { prSetProblem } from "./deliver-reviewers.ts";
import { envSetProblem, shownValue } from "./env-local.ts";
import { ALLOW_KEY, readSetProblem, setAllowedReads } from "./guard-allow.ts";
import { repoIdentity } from "./identity.ts";
import { languageSetProblem } from "./language.ts";
import { act, done, fail, type Result } from "./output.ts";
import { isSet, sharedOf, sharedUnder } from "./shared.ts";
import { acceptShared, setShared, sharedSetProblem } from "./shared-command.ts";
import { uiSetProblem } from "./ui.ts";
import { vaultSetProblem } from "./vault.ts";
import { placeRefusal } from "./vault-repo.ts";

export const CONFIG_USAGE =
  "lth config get <key> | lth config set [--shared] <key> <value> [--public] | lth config --user get <key> | lth config --user set <key> <value> | lth config accept [--approve <hash>]";

/** The value in use, with where it comes from when its team shares it; a command not accepted yet says so, and is never hidden. */
function shownRepo(cwd: string, key: string): Result {
  const own = getValue(readRepoConfig(repoIdentity(cwd).id), key);
  const unset = own === undefined || own === null;
  const waits = !isSet(own);
  // The user's own value is read back whatever the shared file holds, unless the two add up.
  const shared = waits || key === "risk.tier2" ? sharedOf(cwd, key) : undefined;
  const under = waits ? sharedUnder(cwd, key) : undefined;

  // A key that holds others is taken one by one: the shared ones, the user's own over them.
  if (under) {
    const value = getValue(over(under.value, key, own), key);

    return done({
      key,
      value: shownValue(key, value),
      from: under.file,
      ...(unset ? {} : { yours: shownValue(key, own) }),
      ...(under.pending.length > 0 ? { pending: under.pending } : {}),
    });
  }

  if (shared === undefined || (!unset && !shared.adds))
    return own === undefined
      ? act(`${key} is not set`, `set it with lth config set ${key} <value>`)
      : done({ key, value: shownValue(key, own) });

  return done({
    key,
    value: shownValue(key, unset ? shared.value : own),
    from: unset ? shared.file : "yours",
    ...(unset ? {} : { shared: shared.value }),
    ...(unset && shared.pending ? { pending: true } : {}),
  });
}

/** The shared settings with the user's own under `key` put over them. */
function over(doc: Document, key: string, own: unknown): Document {
  if (own === null || typeof own !== "object" || Array.isArray(own))
    return own === undefined || own === null ? doc : setValue(doc, key, String(own));

  for (const [k, v] of Object.entries(own)) over(doc, `${key}.${k}`, v);

  return doc;
}

/** Runs `lth config`; `session` is the task whose session calls it, if any. */
export function configCommand(cwd: string, args: string[], session: () => string | undefined): Result {
  // The config steers every gate (risk.tier2 picks the review lenses): a task session reads it, never sets it.
  const refused = (what: string): Result | undefined => {
    const task = session();

    return task === undefined
      ? undefined
      : act(
          `${what} changes how lathe gates every task, and this is the session of task ${task}`,
          `ask the orchestrating session: it runs ${what} from the main checkout`,
        );
  };

  if (args[0] === "accept" && (args.length === 1 || (args.length === 3 && args[1] === "--approve")))
    return refused("lth config accept") ?? acceptShared(cwd, args[2]);

  if (args[0] === "set" && args[1] === "--shared") {
    if (args.length !== 4) return fail("a shared setting takes a key and a value", "lth config set --shared <key> <value>");

    const [, , key, value] = args as [string, string, string, string];
    const unusable = sharedSetProblem(cwd, key, value) ?? setProblem(false, key, value);

    if (unusable) return fail(unusable, "docs/configuration.md lists the settings a team shares");

    return refused(`lth config set --shared ${key}`) ?? setShared(cwd, key, value);
  }

  const user = args[0] === "--user";
  const [action, key, value, ...rest] = user ? args.slice(1) : args;
  const flag = user ? " --user" : "";
  const told = !user && key === "vault.place" && value === "repo" && rest.length === 1 && rest[0] === "--public";

  if (action === "get" && key !== undefined && value === undefined) {
    if (!user) return shownRepo(cwd, key);

    const found = getValue(readUserConfig(), key);

    if (found === undefined) return act(`${key} is not set`, `set it with lth config --user set ${key} <value>`);

    return done({ key, value: shownValue(key, found) });
  }

  if (action === "set" && key !== undefined && value !== undefined && (rest.length === 0 || told)) {
    const no = refused(`lth config${flag} set ${key}`);

    if (no) return no;

    const unusable = setProblem(user, key, value);

    if (unusable) return fail(unusable, `lth config${flag} set ${key} <value> with a value lathe can use`);

    // The user's yes, in a terminal: the one setting the agent may not write (ADR 0051).
    if (user && key === ALLOW_KEY) return setAllowedReads(value);

    if (user) return done({ key, value, file: updateUserConfig((doc) => setValue(doc, key, value)) });

    const place = key === "vault.place" ? placeRefusal(cwd, value, told, () => forgeHere(cwd)) : undefined;

    if (place) return place;

    const { id } = repoIdentity(cwd);
    const file = updateRepoConfig(id, (doc) => setValue(doc, key, value));

    recordEvent(id, { command: "config set", key });

    return done({ key, value: shownValue(key, value), file });
  }

  return fail("wrong arguments for config", CONFIG_USAGE);
}

/** Why a key and value cannot be set, whoever's they are. */
const setProblem = (user: boolean, key: string, value: string): string | undefined =>
  vaultSetProblem(user, key, value) ??
  approvalsSetProblem(user, key, value) ??
  compactSetProblem(user, key, value) ??
  prSetProblem(user, key, value) ??
  languageSetProblem(user, key, value) ??
  envSetProblem(user, key, value) ??
  uiSetProblem(user, key) ??
  readSetProblem(user, key);
