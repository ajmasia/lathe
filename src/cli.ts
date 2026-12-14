#!/usr/bin/env node
import { getValue, readRepoConfig, recordEvent, setValue, writeRepoConfig } from "./config.ts";
import { health, readiness } from "./doctor.ts";
import { repoIdentity } from "./identity.ts";
import { act, done, emit, fail, LthError, type Result } from "./output.ts";
import { repoStateDir } from "./paths.ts";

interface Command {
  name: string;
  usage: string;
  summary: string;
  run(args: string[]): Result;
}

const commands: Command[] = [
  {
    name: "help",
    usage: "lth help",
    summary: "the commands and what they do",
    run: () => done({ commands: commands.map(({ name, usage, summary }) => ({ name, usage, summary })) }),
  },
  {
    name: "repo",
    usage: "lth repo",
    summary: "the current repo's id, where it came from, and where its config and state live",
    run: () => {
      const identity = repoIdentity(process.cwd());
      return done({ ...identity, state: repoStateDir(identity.id) });
    },
  },
  {
    name: "config",
    usage: "lth config get <key> | lth config set <key> <value>",
    summary: "read or write the current repo's config, kept outside the repo",
    run: ([action, key, value, ...rest]) => {
      const { id } = repoIdentity(process.cwd());
      if (action === "get" && key !== undefined && value === undefined) {
        const found = getValue(readRepoConfig(id), key);
        if (found === undefined) return act(`${key} is not set`, `set it with lth config set ${key} <value>`);
        return done({ key, value: found });
      }
      if (action === "set" && key !== undefined && value !== undefined && rest.length === 0) {
        const file = writeRepoConfig(id, setValue(readRepoConfig(id), key, value));
        recordEvent(id, { command: "config set", key });
        return done({ key, value, file });
      }
      return fail("wrong arguments for config", "lth config get <key> | lth config set <key> <value>");
    },
  },
  {
    name: "doctor",
    usage: "lth doctor",
    summary: "lathe's health on this machine and whether this repo is ready, apart",
    run: () => {
      const data = { health: health(), readiness: readiness(process.cwd()) };
      if (!data.health.every((c) => c.ok)) return fail("lathe cannot run here", "fix the failed health checks", data);
      if (!data.readiness.every((c) => c.ok)) return act("this repo is not ready", "fix the failed readiness checks (set the repo up with lth config set)", data);
      return done(data);
    },
  },
];

function main(argv: string[]): Result {
  const [name = "help", ...args] = argv;
  const command = commands.find((c) => c.name === name);
  if (!command) return fail(`unknown command: ${name}`, "run lth help for the commands");
  try {
    return command.run(args);
  } catch (e) {
    if (e instanceof LthError) return { ok: false, code: e.code, error: e.message, hint: e.hint };
    return fail(e instanceof Error ? e.message : String(e), "this is a bug in lth: report it with the command you ran");
  }
}

emit(main(process.argv.slice(2)));
