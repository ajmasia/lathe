import { realpathSync } from "node:fs";
import { basename, isAbsolute, resolve, sep } from "node:path";

export interface Where {
  home: string;
  cwd: string;
  /** The agent's own credential files, home-relative, from its adapter. */
  agent?: string[];
}

interface Rule {
  kind: string;
  /** Home-relative files or directories (a directory covers what is under it). */
  home?: string[];
  test?: (path: string, where: Where) => boolean;
}

const under = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);

const RULES: Rule[] = [
  { kind: "an SSH key or config", home: [".ssh"] },
  { kind: "a GPG key", home: [".gnupg"] },
  { kind: "a password store", home: [".password-store"] },
  { kind: "cloud credentials", home: [".aws", ".config/gcloud", ".azure"] },
  { kind: "registry credentials", home: [".docker/config.json", ".npmrc", ".pypirc", ".cargo/credentials", ".cargo/credentials.toml"] },
  { kind: "cluster credentials", home: [".kube/config"] },
  {
    kind: "git or forge credentials",
    home: [".netrc", ".git-credentials", ".config/git/credentials", ".config/gh/hosts.yml", ".config/tea/config.yml"],
  },
  { kind: "a vault token", home: [".vault-token"] },
  { kind: "a shell history", home: [".bash_history", ".zsh_history", ".local/share/fish/fish_history"] },
  {
    kind: "a token file",
    test: (path, where) => under(path, resolve(where.home, ".config")) && /token|secret|credential/i.test(basename(path)),
  },
  {
    kind: "an environment file",
    test: (path) => /^\.env(rc|\..+)?$/.test(basename(path)) && !/^\.env\.(example|sample|template|dist)$/.test(basename(path)),
  },
  { kind: "a private key or certificate store", test: (path) => /\.(pem|key|p12|pfx|jks|keystore)$/i.test(path) },
  { kind: "an SSH key", test: (path) => /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/.test(basename(path)) },
];

/** Public keys and known hosts are not secrets, even inside ~/.ssh. */
const PUBLIC = (path: string) => /\.pub$/.test(path) || basename(path) === "known_hosts";

/** `~`, `$HOME` and `${HOME}` at the start, expanded; then resolved from the cwd, dot segments and doubled slashes gone. */
function absolute(path: string, where: Where): string {
  const expanded = path.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, where.home);

  return isAbsolute(expanded) ? resolve(expanded) : resolve(where.cwd, expanded);
}

function kindOf(path: string, where: Where): string | undefined {
  if (PUBLIC(path)) return undefined;

  if (where.agent?.some((p) => under(path, resolve(where.home, p)))) return "the agent's own credentials";

  for (const rule of RULES) {
    if (rule.home?.some((p) => under(path, resolve(where.home, p)))) return rule.kind;

    if (rule.test?.(path, where)) return rule.kind;
  }

  return undefined;
}

/** What kind of credential `path` is (as written, then where a symlink points), or undefined. */
export function credentialReason(path: string, where: Where): string | undefined {
  const full = absolute(path, where);
  const direct = kindOf(full, where);

  if (direct) return direct;

  try {
    const real = realpathSync(full);

    return real === full ? undefined : kindOf(real, where);
  } catch {
    return undefined;
  }
}

export const isCredentialPath = (path: string, where: Where): boolean => credentialReason(path, where) !== undefined;

/**
 * The credential a shell command names as plain text, or undefined. Words are split on spaces, quotes
 * and shell punctuation and judged as paths; `--opt=path` counts. No shell parsing: an obfuscated name
 * is outside the accident threat model (ADR 0003).
 */
export function commandCredential(command: string, where: Where): string | undefined {
  const words = command.split(/[\s'"`;|&()<>]+/).filter(Boolean);

  for (const word of words) {
    const value = word.includes("=") ? word.slice(word.indexOf("=") + 1) : word;

    if (!/[/.~$]/.test(value)) continue;

    const kind = credentialReason(value, where);

    if (kind) return kind;
  }

  return undefined;
}

export const commandTouchesCredential = (command: string, where: Where): boolean => commandCredential(command, where) !== undefined;
