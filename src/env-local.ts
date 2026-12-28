/**
 * What `lth env` may be pointed at (#227): this machine only. As the git guard, it matches plain text against
 * accidents and parses no shell: a script that reaches another host by itself is not seen.
 */

/** The settings that are commands, by the `lth env` action that runs each. */
export const ENV_COMMANDS = { up: "env.up", status: "env.status", down: "env.down", reset: "env.reset" } as const;

const SETTINGS = ["env.url", ...Object.values(ENV_COMMANDS), "env.test_data", "env.timeout"];

const isLocal = (host: string) => /^(localhost|127\.0\.0\.1|\[::1\]|([a-z0-9_-]+\.)+localhost)$/i.test(host);

/** A URL's host, or undefined when it cannot be read; `{port}` and a port in a variable count as any port. */
function hostOf(url: string): string | undefined {
  const plain = url.replaceAll("{port}", "1").replace(/:\$(\w+|\{[^}]*\})(?=[/?#]|$)/, ":1");

  return URL.canParse(plain) ? new URL(plain).hostname : undefined;
}

/** Why `env.url` cannot be this, or undefined. */
export function urlProblem(url: string): string | undefined {
  if (/^https?:\/\//i.test(url) && isLocal(hostOf(url) ?? "")) return undefined;

  return "env.url is an http or https URL on this machine (localhost, 127.0.0.1, [::1] or a *.localhost host), nothing else";
}

/** Whether a word names a place on another host, as scp and rsync read one: `host:path`, with no slash before the colon. */
const isRemotePath = (word: string) => /^[^-/:][^/:]*:/.test(word);

/** Why a command is not one for this machine, or undefined: a URL with another host, or a program that works on one. */
export function commandProblem(command: string): string | undefined {
  // Quotes and line continuations gone, so `"ssh"` and `sh -c "ssh host"` read as what they run.
  const text = command.replace(/\\\r?\n/g, " ").replace(/["'\\]/g, "");

  for (const [url] of text.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s;|&<>()`]*/gi)) {
    // A path with no host at all (`sqlite:///tmp/x.db`) is a file here.
    if (/^(?!https?:)[^:]+:\/\/\//i.test(url)) continue;

    if (!isLocal(hostOf(url) ?? "")) return `it holds a ${url.split(":")[0]} URL whose host is not local`;
  }

  for (const part of text.split(/[;|&<>()`\r\n]/)) {
    const words = part.split(/\s+/).filter(Boolean);

    for (const [i, word] of words.entries()) {
      const program = word.slice(word.lastIndexOf("/") + 1);

      if (["ssh", "kubectl", "helm"].includes(program)) return `it runs ${program}, which works on another host`;

      if (["scp", "rsync"].includes(program) && words.slice(i + 1).some(isRemotePath)) return `it runs ${program} with another host`;
    }
  }

  return undefined;
}

/** Why `lth config [--user] set <key> <value>` cannot take this environment setting, or undefined. */
export function envSetProblem(user: boolean, key: string, value: string): string | undefined {
  if (key === "env" || SETTINGS.some((s) => key.startsWith(`${s}.`)))
    return `${key} would break lathe's env settings: set one of ${SETTINGS.join(", ")} itself`;

  if (!SETTINGS.includes(key)) return undefined;

  if (user) return `${key} is a repo setting only: one on this machine would never be read`;

  // An empty value unsets it.
  if (value.trim() === "" || key === "env.test_data") return undefined;

  if (key === "env.url") return urlProblem(value);

  if (key === "env.timeout")
    return /^[1-9]\d*$/.test(value) ? undefined : `env.timeout is a whole number of seconds, not ${JSON.stringify(value)}`;

  const problem = commandProblem(value);

  return problem && `${key} may only reach this machine: ${problem}`;
}

/** A config value as `lth config` may show it: `env.test_data` is shown by `lth env status` only. */
export function shownValue(key: string, value: unknown): unknown {
  const hidden = "set; lth env status shows it";

  if (key === "env.test_data") return hidden;

  if (key !== "env" || value === null || typeof value !== "object" || !("test_data" in value)) return value;

  return { ...value, test_data: hidden };
}
