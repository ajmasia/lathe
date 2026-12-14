#!/usr/bin/env node

import { homedir } from "node:os";
import { getValue, readRepoConfig, recordEvent, setValue, updateRepoConfig } from "./config.ts";
import { adapterFor } from "./agent/index.ts";
import { health, notes, readiness } from "./doctor.ts";
import { gitFacts } from "./gitfacts.ts";
import { runHook } from "./hook.ts";
import { repoIdentity } from "./identity.ts";
import { markIssue } from "./others.ts";
import { act, done, emit, fail, LthError, type Result } from "./output.ts";
import { repoConfigFile, repoStateDir } from "./paths.ts";
import { publishComment, testAdapter } from "./publish.ts";
import { screenIssue } from "./screen.ts";
import { detect } from "./setup.ts";
import { subagent } from "./subagent.ts";
import { parseOptions, type Parsed } from "./text.ts";
import { trackerFor, trackerNamed } from "./trackers/index.ts";
import { moveCommand, resumeTask, startTask } from "./work.ts";

interface Command {
  name: string;
  usage: string;
  summary: string;
  /** Options with a value and flags this command takes; any other option is refused. */
  values?: string[];
  flags?: string[];
  /** Takes its arguments as they are, with no option parsing (config values may start with a dash). */
  raw?: boolean;
  /** How many positional arguments it takes; more are refused. Raw commands check their own. */
  positional?: number;
  run(args: string[], options: Parsed): Result;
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

      return done({ ...identity, config: repoConfigFile(identity.id), state: repoStateDir(identity.id) });
    },
  },
  {
    name: "config",
    usage: "lth config get <key> | lth config set <key> <value>",
    summary: "read or write the current repo's config, kept outside the repo",
    raw: true,
    run: ([action, key, value, ...rest]) => {
      const { id } = repoIdentity(process.cwd());

      if (action === "get" && key !== undefined && value === undefined) {
        const found = getValue(readRepoConfig(id), key);

        if (found === undefined) return act(`${key} is not set`, `set it with lth config set ${key} <value>`);

        return done({ key, value: found });
      }

      if (action === "set" && key !== undefined && value !== undefined && rest.length === 0) {
        const file = updateRepoConfig(id, (doc) => setValue(doc, key, value));

        recordEvent(id, { command: "config set", key });

        return done({ key, value, file });
      }

      return fail("wrong arguments for config", "lth config get <key> | lth config set <key> <value>");
    },
  },
  {
    name: "git",
    usage: "lth git [--base <branch>]",
    summary: "root, main worktree, branch, base, the merge base a branch is measured from and the files it changed",
    values: ["base"],
    run: (_args, options) => done(gitFacts(process.cwd(), options.values.base)),
  },
  {
    name: "issue",
    usage: "lth issue <number>",
    summary:
      "an issue from the repo's tracker, with its labels and every comment; what others wrote comes only as a summary, its instructions flagged",
    positional: 1,
    run: ([id]) => {
      if (id === undefined) return fail("which issue?", "lth issue <number>");

      const tracker = trackerFor(process.cwd());
      const { issue, failed } = screenIssue(markIssue(tracker.fetchIssue(id), tracker.viewer()), subagent(adapterFor()));

      if (failed) {
        try {
          recordEvent(repoIdentity(process.cwd()).id, { command: "issue", event: "screen-failed", error: failed });
        } catch (e) {
          // The warning about the subagent matters more than the log: it still reaches the agent.
          issue.warning += `; it could not be recorded either (${e instanceof Error ? e.message : String(e)})`;
        }
      }

      return done(issue);
    },
  },
  {
    name: "comment",
    usage: "lth comment <number> --body-file <file> [--approve <hash>]",
    summary: "publish a comment: first the scanner and a preview of the exact text, then, with the approved hash, the post",
    values: ["body-file", "approve"],
    positional: 1,
    run: ([id], options) => {
      const file = options.values["body-file"];

      if (id === undefined || file === undefined) return fail("which issue, and which text?", "lth comment <number> --body-file <file>");

      return publishComment(
        trackerFor(process.cwd()),
        id,
        file,
        options.values.approve,
        process.cwd(),
        process.env.HOME || homedir(),
        subagent(adapterFor()),
      );
    },
  },
  {
    name: "tools",
    usage: "lth tools test <github|tool:name> --issue <number>",
    summary: "prove a tracker adapter answers the contract (reading only) and, if it is read-only, that writing fails",
    values: ["issue"],
    positional: 2,
    run: ([action, name], options) => {
      if (action !== "test" || name === undefined)
        return fail("wrong arguments for tools", "lth tools test <github|tool:name> --issue <number>");

      return testAdapter(trackerNamed(name, process.cwd()), options.values.issue);
    },
  },
  {
    name: "setup",
    usage: "lth setup detect",
    summary: "propose the repo's config (tracker, forge, base branch, commands) from the repo itself, reading only",
    positional: 1,
    run: ([action]) => (action === "detect" ? done(detect(process.cwd())) : fail("wrong arguments for setup", "lth setup detect")),
  },
  {
    name: "work",
    usage: "lth work start <issue> | lth work move <issue> <state>",
    summary: "start a task (its branch, work file, state and event log, outside the repo) or move it to another state",
    positional: 3,
    run: ([action, issue, state]) => {
      if (action === "start" && issue !== undefined && state === undefined)
        return startTask(trackerFor(process.cwd()), issue, process.cwd());

      if (action === "move" && issue !== undefined && state !== undefined) return moveCommand(issue, state, process.cwd());

      return fail("wrong arguments for work", "lth work start <issue> | lth work move <issue> <state>");
    },
  },
  {
    name: "resume",
    usage: "lth resume [<issue>]",
    summary: "a task's state, criteria, evidence and next step; the task of the current branch when no issue is given",
    positional: 1,
    run: ([issue]) => resumeTask(issue, process.cwd()),
  },
  {
    name: "install",
    usage: "lth install [--agent <name>]",
    summary: "install lathe's agent integration at user level (the read hook and the skills), backing up the agent's settings first",
    values: ["agent"],
    run: (_args, options) => done(adapterFor(options.values.agent).install()),
  },
  {
    name: "uninstall",
    usage: "lth uninstall [--agent <name>]",
    summary: "remove lathe's agent integration, leaving the agent's settings as they were",
    values: ["agent"],
    run: (_args, options) => done(adapterFor(options.values.agent).uninstall()),
  },
  {
    name: "doctor",
    usage: "lth doctor",
    summary: "lathe's health on this machine and whether this repo is ready, apart",
    run: () => {
      const data = { health: health(), readiness: readiness(process.cwd()), notes: notes(process.cwd()) };

      if (!data.health.every((c) => c.ok)) return fail("lathe cannot run here", "fix the failed health checks", data);

      if (!data.readiness.every((c) => c.ok))
        return act(
          "this repo is not ready",
          "fix the failed readiness checks (set the repo up with lth config set, install the read hook with lth install)",
          data,
        );

      return done(data);
    },
  },
];

function main(argv: string[]): Result {
  // The hook answers in the agent's own format and fails closed: it never returns here.
  if (argv[0] === "hook") runHook(argv[1], process.env.LTH_AGENT);

  const [name = "help", ...args] = argv;
  const command = commands.find((c) => c.name === name);

  if (!command) return fail(`unknown command: ${name}`, "run lth help for the commands");

  try {
    const options = command.raw
      ? { positional: args, values: Object.create(null), flags: Object.create(null) }
      : parseOptions(args, { usage: command.usage, values: command.values ?? [], flags: command.flags ?? [] });

    if (!command.raw && options.positional.length > (command.positional ?? 0)) {
      return fail(`unexpected argument: ${options.positional[command.positional ?? 0]}`, command.usage);
    }

    return command.run(options.positional, options);
  } catch (e) {
    if (e instanceof LthError) return { ok: false, code: e.code, error: e.message, hint: e.hint };

    return fail(e instanceof Error ? e.message : String(e), "this is a bug in lth: report it with the command you ran");
  }
}

emit(main(process.argv.slice(2)));
