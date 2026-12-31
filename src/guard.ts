import { join, resolve, sep } from "node:path";
import { commandCredential, credentialPaths, credentialReason, expandBraces, type Where } from "./credentials.ts";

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

const under = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);

const escape = (c: string) => c.replace(/[.+^${}()|\\\][]/g, "\\$&");

/**
 * A glob over full paths as ripgrep reads it: a `**` folder is any number of folders, none included; `*` and `?`
 * stay in one folder and match a leading dot too; character classes as written.
 */
export function globRegex(glob: string): RegExp {
  let out = "";

  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    const end = c === "[" ? glob.indexOf("]", i + 2) : -1;

    if (glob.startsWith("**/", i)) {
      out += "(?:[^/]*/)*";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      out += ".*";
      i += 1;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (end > 0) {
      const body = glob.slice(i + 1, end).replaceAll("\\", "\\\\");

      out += `[${body.startsWith("!") ? "^" + body.slice(1) : body}]`;
      i = end;
    } else out += escape(c);
  }

  return new RegExp(`^${out}$`);
}

/**
 * Concrete credential paths a glob under `base` is tried against: the home's credential files and
 * folders, and credential names under `base` and under the glob's own folders, wildcards filled.
 */
function probes(base: string, glob: string, where: Where): string[] {
  const out: string[] = [];
  const folder = glob.slice(0, glob.lastIndexOf("/"));
  const fill = (s: string) => s.replace(/\[!?([^\]])[^\]]*\]/g, "$1").replace(/[*?]+/g, "x");
  const folders = new Set([base, `${base}/x`, fill(folder.replaceAll("**/", "")), fill(folder.replaceAll("**/", "x/"))]);

  for (const path of credentialPaths(where)) out.push(path, `${path}/x`, ...CANDIDATES.map((c) => `${path}/${c}`));

  const last = glob.slice(glob.lastIndexOf("/") + 1);
  const own = [fill(last), last.replace(/\[!?([^\]])[^\]]*\]/g, "$1").replace(/[*?]+/g, "")].filter(Boolean);

  for (const dir of folders) out.push(...[...CANDIDATES, ...own].map((c) => `${dir}/${c}`));

  return out;
}

/**
 * A glob judged as the paths it could match. A glob with no slash matches at any depth, as ripgrep's
 * do. When it names something (not only wildcards), it is tried against concrete
 * credential paths; a glob of only wildcards is a search over everything, which is allowed.
 */
function patternReason(pattern: string, base: string, where: Where): string | undefined {
  for (const name of expandBraces(pattern)) {
    const glob = name.startsWith("/") ? name : name.includes("/") ? join(base, name) : `${base}/**/${name}`;
    const literal = name.replace(/\[[^\]]*\]/g, "").replace(/[*?/]/g, "");

    if (!/[*?[]/.test(glob)) {
      const kind = credentialReason(glob, where);

      if (kind) return kind;

      continue;
    }

    if (literal === "") continue;

    const regex = globRegex(glob);

    for (const probe of probes(base, glob, where)) {
      if (!regex.test(probe)) continue;

      const kind = credentialReason(probe, where);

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
      // A glob is never the exact path the user allowed: only a path of its own is.
      const all = { ...where, allow: undefined };
      const base = resolve(where.cwd, (request.base ?? where.cwd).replace(/^~(?=\/|$)/, where.home));

      for (const path of request.paths ?? []) {
        const kind = credentialReason(path, where);

        if (kind) return kind;
      }

      const narrowed = request.patterns.some((p) => /[^*?/[\]]/.test(p.replace(/\[[^\]]*\]/g, "")));

      const homes = [where.home, where.env?.HOME].filter((h): h is string => !!h);

      if (!narrowed && !homes.some((h) => under(h, base))) {
        const held = credentialPaths(where).find((p) => p !== base && p.startsWith(base + "/"));

        if (held) return credentialReason(held, all);
      }

      for (const pattern of request.patterns) {
        const kind = patternReason(pattern.replace(/^~(?=\/|$)/, where.home), base, all);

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
  "Recover: lathe does not let the agent read credential files. If this file holds no secret, ask the user to rename it " +
  "or to share the part you need; if it does, ask the user to do the step that needs it.";
