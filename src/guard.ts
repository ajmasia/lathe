import { join } from "node:path";
import { commandCredential, credentialReason, expandBraces, type Where } from "./credentials.ts";

/** What a tool call would read, in terms no agent owns. */
export type ReadRequest =
  | { kind: "paths"; paths: string[] }
  | { kind: "patterns"; base?: string; patterns: string[]; paths?: string[] }
  | { kind: "command"; command: string }
  | { kind: "none" };

/** Credential file names a glob's last segment is tried against, when it says something about the name. */
const CANDIDATES = [
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  ".env",
  ".envrc",
  ".env.local",
  "x.pem",
  "x.key",
  "x.p12",
  "x.pfx",
  "x.jks",
  "x.keystore",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".vault-token",
  ".bash_history",
  ".zsh_history",
  ".credentials.json",
  "credentials",
  "config",
  "config.json",
  "hosts.yml",
  "token",
  "secret",
];

const WILD = /[*?[]/;

/** One path segment of a glob as a regular expression: `*`, `?` and character classes. */
function segmentRegex(segment: string): RegExp {
  let out = "";

  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;
    const end = c === "[" ? segment.indexOf("]", i + 2) : -1;

    if (c === "*") out += ".*";
    else if (c === "?") out += ".";
    else if (end > 0) {
      const body = segment.slice(i + 1, end).replaceAll("\\", "\\\\");

      out += `[${body.startsWith("!") ? "^" + body.slice(1) : body}]`;
      i = end;
    } else out += c.replace(/[.+^${}()|\\\][]/g, "\\$&");
  }

  return new RegExp(`^${out}$`);
}

/** A glob with its wildcards read one way: `*` and `?` as `fill`, a character class as its first character. */
const filled = (glob: string, fill: string) =>
  glob
    .replaceAll("**", "x")
    .replace(/\[!?([^\]])[^\]]*\]/g, "$1")
    .replaceAll("*", fill)
    .replaceAll("?", fill || "x");

/**
 * A glob judged as the paths it could match: each name of a brace list with its wildcards read as
 * nothing and as a name, then, when its last segment names something, each credential name it matches.
 */
function patternReason(pattern: string, where: Where): string | undefined {
  for (const name of expandBraces(pattern)) {
    for (const fill of ["", "x"]) {
      const kind = credentialReason(filled(name, fill), where);

      if (kind) return kind;
    }

    const slash = name.lastIndexOf("/");
    const last = name.slice(slash + 1);
    const literal = last.replace(/\[[^\]]*\]/g, "").replace(/[*?]/g, "");

    if (!WILD.test(last) || literal === "") continue;

    const regex = segmentRegex(last);
    const dir = filled(name.slice(0, slash + 1), "x");

    for (const candidate of CANDIDATES) {
      if (candidate.startsWith(".") && !last.startsWith(".")) continue;

      if (!regex.test(candidate)) continue;

      const kind = credentialReason(dir + candidate, where);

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
