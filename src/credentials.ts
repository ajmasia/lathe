import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, resolve, sep } from "node:path";

export interface Where {
  home: string;
  cwd: string;
  /** The agent's own credential files, absolute or home-relative, from its adapter. */
  agent?: string[];
  /** Leave out the rules that match a word in a name (a bare shell word that names no file there). */
  strict?: boolean;
  /** The environment, for the places tools' variables move their credentials to. */
  env?: NodeJS.ProcessEnv;
  /** Files the user lets the agent read (`read.allow`), absolute: each exactly, and only while it is a file, not a link. */
  allow?: string[];
}

interface Rule {
  kind: string;
  /** Home-relative files or directories (a directory covers what is under it). */
  home?: string[];
  test?: (path: string, where: Where) => boolean;
  /** Matched by a word in a name, so a bare shell word counts only when the file is there. */
  loose?: boolean;
}

const under = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);

const RULES: Rule[] = [
  { kind: "an SSH key or config", home: [".ssh"] },
  { kind: "a GPG key", home: [".gnupg"] },
  { kind: "a password store", home: [".password-store"] },
  { kind: "cloud credentials", home: [".aws", ".config/gcloud", ".azure"] },
  {
    kind: "registry credentials",
    home: [
      ".docker/config.json",
      ".config/containers/auth.json",
      ".npmrc",
      ".yarnrc.yml",
      ".pypirc",
      ".cargo/credentials",
      ".cargo/credentials.toml",
      ".gem/credentials",
      ".m2/settings.xml",
      ".gradle/gradle.properties",
      ".composer/auth.json",
      ".config/composer/auth.json",
      ".terraform.d/credentials.tfrc.json",
    ],
  },
  { kind: "cluster credentials", home: [".kube/config"] },
  {
    kind: "git or forge credentials",
    home: [".netrc", ".git-credentials", ".config/git/credentials", ".config/gh/hosts.yml", ".config/tea/config.yml"],
  },
  { kind: "a vault token", home: [".vault-token"] },
  { kind: "a shell history", home: [".bash_history", ".zsh_history", ".local/share/fish/fish_history"] },
  {
    kind: "a token file",
    loose: true,
    test: (path, where) =>
      [resolve(where.home, ".config"), where.env?.XDG_CONFIG_HOME].some((dir) => dir && isAbsolute(dir) && under(path, dir)) &&
      /token|secret|credential/i.test(basename(path)),
  },
  {
    kind: "an environment file",
    test: (path) => /^\.env(rc|[.-].+)?$/.test(basename(path)) && !/^\.env[.-](example|sample|template|dist)$/.test(basename(path)),
  },
  { kind: "an environment file", loose: true, test: (path) => /^.+\.env$/.test(basename(path)) },
  { kind: "a private key or certificate store", test: (path) => /\.(pem|key|p12|pfx|jks|keystore)$/i.test(path) },
  { kind: "an SSH key", test: (path) => /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/.test(basename(path)) },
];

/** The credential files and folders named by place: the home's and the agent's, absolute. */
export const credentialPaths = (where: Where): string[] => [
  ...RULES.flatMap((rule) => (rule.home ?? []).map((p) => resolve(where.home, p))),
  ...(where.agent ?? []).map((p) => resolve(where.home, p)),
  ...movedPaths(where).map((m) => m.path),
];

/** Credentials where their tools' environment variables put them, absolute paths only. */
function movedPaths(where: Where): { kind: string; path: string }[] {
  const env = where.env ?? {};
  const out: { kind: string; path: string }[] = [];

  const add = (kind: string, value: string | undefined, ...rest: string[]) => {
    if (value && isAbsolute(value)) out.push({ kind, path: resolve(value, ...rest) });
  };

  for (const file of ["gh/hosts.yml", "git/credentials", "tea/config.yml", "gcloud", "containers/auth.json", "composer/auth.json"]) {
    add("credentials under the config folder", env.XDG_CONFIG_HOME, file);
  }

  add("git or forge credentials", env.GH_CONFIG_DIR, "hosts.yml");
  add("cloud credentials", env.AWS_SHARED_CREDENTIALS_FILE);
  add("cloud credentials", env.AWS_CONFIG_FILE);
  add("cloud credentials", env.CLOUDSDK_CONFIG);
  add("registry credentials", env.DOCKER_CONFIG, "config.json");
  add("a GPG key", env.GNUPGHOME);
  add("a password store", env.PASSWORD_STORE_DIR);

  for (const file of (env.KUBECONFIG ?? "").split(":")) add("cluster credentials", file);

  return out;
}

/** Public keys and known hosts are not secrets, even inside ~/.ssh. */
const PUBLIC = (path: string) => /\.pub$/.test(path) || basename(path) === "known_hosts";

/** Backslashes read as slashes; `~`, `$HOME`, `${HOME}` and PowerShell's `$env:HOME` or `$env:USERPROFILE` at the start, expanded; then resolved from the cwd, dot segments and doubled slashes gone. */
/** A leading `$NAME` or `${NAME}` other than the home, from the environment, when it is set to an absolute path. */
function expandVariable(path: string, where: Where): string {
  return path.replace(/^\$(?:\{(\w+)\}|(\w+))(?=\/|$)/, (whole, a: string | undefined, b: string | undefined) => {
    const value = where.env?.[a ?? b ?? ""];

    return a === "HOME" || b === "HOME" || !value || !isAbsolute(value) ? whole : value;
  });
}

export function absolute(path: string, where: Where): string {
  const expanded = expandVariable(path.replaceAll("\\", "/"), where).replace(
    /^(~|\$HOME|\$\{HOME\}|\$env:HOME|\$env:USERPROFILE)(?=\/|$)/i,
    where.home,
  );

  return isAbsolute(expanded) ? resolve(expanded) : resolve(where.cwd, expanded);
}

function kindOf(path: string, where: Where): string | undefined {
  if (PUBLIC(path)) return undefined;

  if (where.agent?.some((p) => under(path, resolve(where.home, p)))) return "the agent's own credentials";

  for (const rule of RULES) {
    if (where.strict && rule.loose) continue;

    if (rule.home?.some((p) => under(path, resolve(where.home, p)))) return rule.kind;

    if (rule.test?.(path, where)) return rule.kind;
  }

  return movedPaths(where).find((m) => under(path, m.path))?.kind;
}

function isAllowed(path: string, where: Where): boolean {
  if (!where.allow?.includes(path)) return false;

  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** What kind of credential `path` is (as written, then where a symlink points), or undefined. */
export function credentialReason(path: string, where: Where): string | undefined {
  const full = absolute(path, where);
  const direct = isAllowed(full, where) ? undefined : kindOf(full, where);

  if (direct) return direct;

  try {
    const real = realpathSync(full);

    return real === full || isAllowed(real, where) ? undefined : kindOf(real, where);
  } catch {
    return undefined;
  }
}

export const isCredentialPath = (path: string, where: Where): boolean => credentialReason(path, where) !== undefined;

/** Every name a brace list writes: `a.{pem,key}` gives `a.pem` and `a.key`; nested lists too, at most 256 names. */
export function expandBraces(text: string): string[] {
  const out: string[] = [];
  const pending = [text];

  while (pending.length > 0 && out.length < 256) {
    const item = pending.pop()!;
    const open = item.lastIndexOf("{");
    const close = open < 0 ? -1 : item.indexOf("}", open);

    if (close < 0) {
      out.push(item);

      continue;
    }

    const head = item.slice(0, open);
    const tail = item.slice(close + 1);

    for (const option of item.slice(open + 1, close).split(",")) pending.push(head + option + tail);
  }

  return out;
}

/**
 * A key name only code writes (#335), ending in `.key`: a keyboard event's receiver, alone or at the end of a
 * chain (`event.key`, `this.nativeEvent.key`, `event?.key`, `event!.key`), or a simple index right before the
 * ending (`items[0].key`, `rows[i].key`). A leading `!`, `(`, `{` or `[` is code too (`!e.key`,
 * `[event.key, event.code]`), and so is a template's whole `${…}` (judged before its braces expand), but never
 * a shell variable (`$e.key`, `${e}.key`). Still a key when a file of that name, with or without its leading
 * code, or that the word matches as a glob, is there.
 */
const CODE_KEY = /^[!({[]*(?:[A-Za-z_]\w*\??\.)*(?:(?:event|e|evt|ev|nativeEvent|keyEvent)[?!]?|[A-Za-z_]\w*\[\w+\])\.key$/;

/** Whether a file in the folder has the name, or matches it read as a glob of `?` and a simple `[…]`. */
function named(name: string, dir: string): boolean {
  if (existsSync(resolve(dir, name))) return true;

  const pattern = name.replace(/\[[\w$]+\]|\?|[\\^$.|+(){}[\]*]/g, (part) => {
    if (part === "?") return ".";

    return part.length > 1 ? part : "\\" + part;
  });

  try {
    return readdirSync(dir).some((file) => new RegExp(`^${pattern}$`).test(file));
  } catch {
    return false;
  }
}

/** A shell command's words as plain text: split on spaces, quotes and shell punctuation. */
export const commandWords = (command: string): string[] =>
  command
    .replace(/["']/g, "")
    .split(/[\s`;|&()<>]+/)
    .filter(Boolean);

/**
 * The credential a shell command names as plain text, or undefined. Words are split on spaces, quotes
 * and shell punctuation, their braces expanded, and each judged as a path, whole and split on `@`, `:`
 * and `,` (`curl -d @file`, `-v src:dst`); `--opt=path` counts. A bare name is judged from the cwd and
 * from every folder a `cd` word names. No shell parsing: an obfuscated name is outside the accident
 * threat model (ADR 0003).
 */
export function commandCredential(command: string, where: Where): string | undefined {
  const words = commandWords(command);
  const dirs = [where.cwd];
  // Where a chain of cds may lead, each from every folder so far; past the cap, no code-shaped word is excused.
  const reach = new Set([where.cwd]);
  let capped = false;

  for (let i = 0; i < words.length - 1; i++) {
    if (!/^(cd|pushd|chdir|Set-Location|sl)$/i.test(words[i]!)) continue;

    dirs.push(absolute(words[i + 1]!, where));

    for (const dir of [...reach]) {
      if (reach.size >= 64) capped = true;
      else reach.add(absolute(words[i + 1]!, { ...where, cwd: dir }));
    }
  }

  const excuse = (name: string) =>
    !capped && CODE_KEY.test(name) && ![...reach].some((dir) => named(name, dir) || named(name.replace(/^[!({[]+/, ""), dir));

  for (const word of words) {
    const value = word.includes("=") ? word.slice(word.indexOf("=") + 1) : word;
    const values = new Set([value, ...value.split(/[@:,]/)]);

    for (const part of values) {
      const template = /^\$\{([^{}$]+)\}$/.exec(part)?.[1];

      if (template && excuse(template)) continue;

      for (const name of expandBraces(part)) {
        if (name === "") continue;

        if (excuse(name)) continue;

        for (const cwd of dirs) {
          const here = { ...where, cwd };
          const bare = !/[/\\~$]/.test(name) && !existsSync(absolute(name, here));
          const kind = credentialReason(name, bare ? { ...here, strict: true } : here);

          if (kind) return kind;
        }
      }
    }
  }

  return undefined;
}

export const commandTouchesCredential = (command: string, where: Where): boolean => commandCredential(command, where) !== undefined;
