import { join } from "node:path";
import { commandCredential, credentialReason, expandBraces, type Where } from "./credentials.ts";

/** What a tool call would read, in terms no agent owns. */
export type ReadRequest =
  | { kind: "paths"; paths: string[] }
  | { kind: "patterns"; base?: string; patterns: string[]; paths?: string[] }
  | { kind: "command"; command: string }
  | { kind: "none" };

/** A glob judged as the paths it could match: each name of a brace list, `*` read as nothing and as a name. */
function patternReason(pattern: string, where: Where): string | undefined {
  for (const name of expandBraces(pattern)) {
    for (const fill of ["", "x"]) {
      const kind = credentialReason(name.replaceAll("**", "x").replaceAll("*", fill), where);

      if (kind) return kind;
    }
  }

  return undefined;
}

/** Why a request would read a credential, or undefined when it would not. */
export function judge(request: ReadRequest, where: Where): string | undefined {
  switch (request.kind) {
    case "paths":
      for (const path of request.paths) {
        const kind = credentialReason(path, where);

        if (kind) return kind;
      }

      return undefined;

    case "patterns": {
      const base = request.base ?? where.cwd;

      for (const path of request.paths ?? []) {
        const kind = credentialReason(path, where);

        if (kind) return kind;
      }

      for (const pattern of request.patterns) {
        const kind = patternReason(pattern.startsWith("/") ? pattern : join(base, pattern), where);

        if (kind) return kind;
      }

      return undefined;
    }

    case "command":
      return commandCredential(request.command, where);

    case "none":
      return undefined;
  }
}

export const RECOVER =
  "Recover: lathe never lets the agent read credential files. If this file holds no secret, ask the user to rename it " +
  "or to share the part you need; if it does, ask the user to do the step that needs it.";
