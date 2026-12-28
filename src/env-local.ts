/**
 * What `lth env` may be pointed at (#227): this machine only. As the git guard, it matches plain text against
 * accidents and parses no shell: a script that reaches another host by itself is not seen.
 */

/** The settings that are commands, by the `lth env` action that runs each. */
export const ENV_COMMANDS = { up: "env.up", status: "env.status", down: "env.down", reset: "env.reset" } as const;

const SETTINGS = ["env.url", ...Object.values(ENV_COMMANDS), "env.test_data", "env.timeout"];

const isLocal = (host: string) => /^(localhost|127\.0\.0\.1|\[::1\]|([a-z0-9_-]+\.)+localhost)$/i.test(host);

/** The text with `{port}`, and a port in a variable (`:$PORT`, `:${PORT:-3000}`), as any port. */
const withPorts = (text: string) => text.replaceAll("{port}", "1").replace(/:\$(\w+|\{[^{}]*\})(?=[\s/?#,;|&<>()`}]|$)/g, ":1");

/** Whether a host, with a port or not, is this machine. */
const isLocalHost = (host: string) => URL.canParse(`http://${host}`) && isLocal(new URL(`http://${host}`).hostname);

/** The query parameters that name the host a database client connects to, over the URL's own. */
const HOST_PARAMS = /^(host|hostaddr|hostname|server|servername)$/i;

/** Whether the URL `text` starts with stays on this machine: every host it lists, and any its query names. */
function staysLocal(text: string): boolean {
  // A list of URLs is told from a URL with a list of hosts (`mongodb://a,b/db`) by the scheme after the comma.
  const own = text.split(/,(?=[a-z][a-z0-9+.-]*:\/\/)/i)[0]!;
  const [, scheme, authority, rest] = /^([a-z][a-z0-9+.-]*):\/\/((?:\$\{[^{}]*\}|[^\s;|&<>()`}/?#])*)([^]*)$/i.exec(own)!;
  const web = /^https?$/i.test(scheme!);
  const hosts = authority!.slice(authority!.lastIndexOf("@") + 1);

  // With no host at all and a path (`sqlite:///tmp/x.db`), it is a file or a socket here.
  if (authority === "" ? web || !rest!.startsWith("/") : !hosts.split(",").every(isLocalHost)) return false;

  if (web) return true;

  // Looked for in the whole word, whatever variables are in it; the `}` that ends a shell default is not the value's.
  return (
    [.../^\S*/.exec(rest!)![0].matchAll(/[?&]([^=?&#]+)=([^?&#;|<>()`]*)/g)]
      .flatMap(([, name, value]) => [...new URLSearchParams(`${name}=${value!.includes("{") ? value : value!.replace(/\}$/, "")}`)])
      .filter(([name]) => HOST_PARAMS.test(name))
      // An empty value is the default, and a path a socket: both are here.
      .every(([, value]) => value.split(",").every((host) => host === "" || host.startsWith("/") || isLocalHost(host)))
  );
}

/** Why `env.url` cannot be this, or undefined. */
export function urlProblem(url: string): string | undefined {
  const plain = withPorts(url);

  if (/^https?:\/\//i.test(url) && URL.canParse(plain) && isLocal(new URL(plain).hostname)) return undefined;

  return "env.url is an http or https URL on this machine (localhost, 127.0.0.1, [::1] or a *.localhost host), nothing else";
}

/** Whether a word names a place on another host, as scp and rsync read one: `host:path`, with no slash before the colon. */
const isRemotePath = (word: string) => /^[^-/:][^/:]*:/.test(word);

/** Why a command is not one for this machine, or undefined: a URL with another host, or a program that works on one. */
export function commandProblem(command: string): string | undefined {
  // Quotes and line continuations gone, so `"ssh"` and `sh -c "ssh host"` read as what they run.
  const text = withPorts(command.replace(/\\\r?\n/g, " ").replace(/["'\\]/g, ""));

  // Each URL is read from its own scheme on, so one inside another's list, default or query is seen too.
  for (const url of text.matchAll(/[a-z][a-z0-9+.-]*:\/\//gi))
    if (!staysLocal(text.slice(url.index))) return `it holds a ${url[0].slice(0, -3)} URL whose host is not local`;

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
