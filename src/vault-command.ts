import { fail, type Result } from "./output.ts";
import { refuseInTaskSession } from "./sessions.ts";
import type { Parsed } from "./text.ts";
import { lintVault } from "./vault-lint.ts";
import { branchNote, wikiInRepo } from "./vault-repo.ts";
import { addSource, initVault, wikiPage } from "./vault-wiki.ts";

export const VAULT_USAGE =
  "lth vault init | lth vault lint | lth vault note [<issue>] [--retro-file <f>] | lth vault wiki <page> --body-file <f> --summary <line> --source <note> [--approve <hash>] | lth vault source <name> --body-file <f> [--kind research|decision]";

/** `lth vault`: the project wiki, wherever the repo keeps it. */
export function vaultCommand([action, name]: string[], options: Parsed, cwd: string, home: string): Result {
  const file = options.values["body-file"];

  if (action === "init" && name === undefined) return initVault(cwd);

  if (action === "lint" && name === undefined) return lintVault(cwd);

  if (action === "note") return branchNote(cwd, home, { issue: name, retro: options.values["retro-file"] });

  // The wiki and its sources steer every later agent: a task session never writes them (ADR 0018), but in the repo,
  // where they are files of its branch and the user approves them in its pull request (ADR 0043).
  if ((action === "source" || (action === "wiki" && options.values.approve !== undefined)) && !wikiInRepo(cwd))
    refuseInTaskSession(cwd, action === "source" ? "lth vault source" : "lth vault wiki --approve");

  if (action === "wiki" && name !== undefined && file !== undefined)
    return wikiPage(cwd, home, name, {
      file,
      summary: options.values.summary ?? "",
      source: options.values.source ?? "",
      approve: options.values.approve,
    });

  if (action === "source" && name !== undefined && file !== undefined)
    return addSource(cwd, home, name, { file, kind: options.values.kind });

  return fail("wrong arguments for vault", VAULT_USAGE);
}
