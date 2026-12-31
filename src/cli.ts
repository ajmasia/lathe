#!/usr/bin/env node

import type { Forge } from "./contract.ts";
import { homedir } from "node:os";
import { getValue, readRepoConfig, readUserConfig, recordEvent, setValue, updateRepoConfig, updateUserConfig } from "./config.ts";
import { adapterFor } from "./agent/index.ts";
import { health, notes, readiness, readinessHint } from "./doctor.ts";
import { gitFacts } from "./gitfacts.ts";
import { runHook } from "./hook.ts";
import { runAsk } from "./worktree-ask.ts";
import { repoIdentity } from "./identity.ts";
import { markIssue } from "./others.ts";
import { act, done, emit, fail, LthError, type Result } from "./output.ts";
import { repoStateDir } from "./paths.ts";
import { movedNotice, repoConfigFile } from "./settings.ts";
import { assignIssue, editIssue, labelIssue, listIssues } from "./publish-edit.ts";
import { screenedIssue, testAdapter } from "./publish.ts";
import { blockIssue, parentIssue, relationsOf } from "./blockers.ts";
import { runPlan } from "./run.ts";
import { commentFrom, issueCreateFrom } from "./publications.ts";
import { acceptDecisions, listDecisions } from "./decisions.ts";
import { setupLabels } from "./labels.ts";
import { detect } from "./setup.ts";
import { proposeInstructions } from "./setup-instructions.ts";
import { capture } from "./capture.ts";
import { checkFlow } from "./check.ts";
import { uiSetProblem } from "./ui.ts";
import { envCommand } from "./env.ts";
import { envSetProblem, shownValue } from "./env-local.ts";
import { subagent } from "./subagent.ts";
import { parseOptions, type Parsed } from "./text.ts";
import { closeTask } from "./deliver-close.ts";
import { createPr } from "./deliver-pr.ts";
import { editPr } from "./deliver-edit.ts";
import { readyPr } from "./deliver-ready.ts";
import { prSetProblem } from "./deliver-reviewers.ts";
import { prChecks } from "./deliver-ci.ts";
import { pushTask } from "./deliver-push.ts";
import { checkCriteria, judgeTask } from "./judge.ts";
import { testTask } from "./testrun.ts";
import { isLens, parseDeclined, reviewPlan, reviewTask } from "./review.ts";
import { reviewAll } from "./review-all.ts";
import { metricsCommand } from "./metrics.ts";
import { board } from "./status.ts";
import { publishPending } from "./orchestrate-publish.ts";
import { sendTo, waitFor } from "./orchestrate-send.ts";
import { waitStatus } from "./orchestrate-wait.ts";
import { refuseInTaskSession, reportTask, taskSessionOf } from "./sessions.ts";
import { isLauncher, openTask, removeWorktree } from "./worktree.ts";
import { forgeFor, trackerFor, trackerNamed } from "./trackers/index.ts";
import { dropTask, moveCommand, resumeTask, startTask } from "./work.ts";
import { vaultSetProblem, wikiIndex } from "./vault.ts";
import { VAULT_USAGE, vaultCommand } from "./vault-command.ts";
import { placeRefusal } from "./vault-repo.ts";
import { approvalsSetProblem } from "./approvals.ts";
import { languageSetProblem, publishedLanguage } from "./language.ts";
import { install, uninstall } from "./runtime.ts";
import { update, version } from "./update.ts";
import { runSessionStart } from "./session-start.ts";
import { compactSetProblem } from "./compact.ts";
import { runPreCompact, runStop } from "./compact-hold.ts";
import { runPromptSubmit, runToolCall } from "./worktree-wake.ts";

interface Command {
  name: string;
  usage: string;
  summary: string;
  /** Options with a value and flags this command takes; any other option is refused. */
  values?: string[];
  flags?: string[];
  /** Options with a value that may be given more than once. */
  lists?: string[];
  /** Takes its arguments as they are, with no option parsing (config values may start with a dash). */
  raw?: boolean;
  /** How many positional arguments it takes; more are refused. Raw commands check their own. */
  positional?: number;
  run(args: string[], options: Parsed): Result;
}

/** The repo's forge, which names the base the lenses read from; none for a repo without one: what it says is then an estimate. */
function forgeHere(cwd: string): Forge | undefined {
  try {
    return forgeFor(cwd);
  } catch (e) {
    if (e instanceof LthError) return undefined;

    throw e;
  }
}

/** The task whose session runs here, if any: outside a git repository, none (C6-1). */
function sessionHere(): string | undefined {
  try {
    return taskSessionOf(process.cwd());
  } catch (e) {
    if (e instanceof LthError) return undefined;

    throw e;
  }
}

const SETUP_USAGE = "lth setup detect | lth setup labels [--create] | lth setup instructions --body-file <f> [--approve <hash>]";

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
    usage:
      "lth config get <key> | lth config set <key> <value> [--public] | lth config --user get <key> | lth config --user set <key> <value>",
    summary:
      "read or write the current repo's config, kept outside the repo; with --user, this machine's own settings, apart from any repo (vault: the knowledge vault's folder); --public, only for vault.place repo, says the user knows who will read it",
    raw: true,
    run: (args) => {
      const user = args[0] === "--user";
      const [action, key, value, ...rest] = user ? args.slice(1) : args;
      const flag = user ? " --user" : "";
      const told = !user && key === "vault.place" && value === "repo" && rest.length === 1 && rest[0] === "--public";

      if (action === "get" && key !== undefined && value === undefined) {
        const found = getValue(user ? readUserConfig() : readRepoConfig(repoIdentity(process.cwd()).id), key);

        if (found === undefined) return act(`${key} is not set`, `set it with lth config${flag} set ${key} <value>`);

        return done({ key, value: shownValue(key, found) });
      }

      if (action === "set" && key !== undefined && value !== undefined && (rest.length === 0 || told)) {
        const session = sessionHere();

        // The config steers every gate (risk.tier2 picks the review lenses): a task session reads it, never sets it.
        if (session !== undefined)
          return act(
            `lth config set changes how lathe gates every task, and this is the session of task ${session}`,
            `ask the orchestrating session: it runs lth config${flag} set ${key} from the main checkout`,
          );

        const unusable =
          vaultSetProblem(user, key, value) ??
          approvalsSetProblem(user, key, value) ??
          compactSetProblem(user, key, value) ??
          prSetProblem(user, key, value) ??
          languageSetProblem(user, key, value) ??
          envSetProblem(user, key, value) ??
          uiSetProblem(user, key);

        if (unusable) return fail(unusable, `lth config${flag} set ${key} <value> with a value lathe can use`);

        if (user) return done({ key, value, file: updateUserConfig((doc) => setValue(doc, key, value)) });

        const refused = key === "vault.place" ? placeRefusal(process.cwd(), value, told, () => forgeHere(process.cwd())) : undefined;

        if (refused) return refused;

        const { id } = repoIdentity(process.cwd());
        const file = updateRepoConfig(id, (doc) => setValue(doc, key, value));

        recordEvent(id, { command: "config set", key });

        return done({ key, value: shownValue(key, value), file });
      }

      return fail("wrong arguments for config", "lth config [--user] get <key> | lth config [--user] set <key> <value>");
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
    usage:
      "lth issue <number> | lth issue create --title <t> --body-file <f> [--label <l>]... [--assignee <person>]... [--blocked-by <n>]... [--parent <n>] [--approve <hash>] | lth issue list [--state open|closed|all] [--label <l>]... | lth issue edit <number> [--title <t>] [--body-file <f>] [--milestone <m>|none] [--approve <hash>] | lth issue label <number> [--add <l>]... [--remove <l>]... | lth issue assign <number> [--add <person>]... [--remove <person>]... | lth issue block <number> [--by <n>]... [--remove <n>]... [--approve <hash>] | lth issue parent <number> --to <n> | --remove <n>",
    summary:
      "an issue from the repo's tracker, with its labels and every comment, what others wrote only as a summary, its instructions flagged; create a new one or edit a title or body (the scanner and a preview of the exact text first, then the approved hash), with the milestone in what is approved; list issues one line each; label one, assign people to it (by name, email, id or me; GitHub: by login) or set its milestone, directly; with its blockers (each open or closed), parent and children, which block and parent record directly (a Blocked by line in the body, where the tracker has nothing else, through the preview)",
    values: ["title", "body-file", "approve", "state", "milestone", "to", "parent"],
    lists: ["label", "add", "remove", "assignee", "by", "blocked-by"],
    positional: 2,
    run: ([id, number], options) => {
      const { title, "body-file": file, approve, state, milestone } = options.values;
      // Every action declares its own options: one meant for another is refused, never dropped.
      const allowed: Record<string, string[]> = {
        create: ["title", "body-file", "approve", "label", "assignee", "blocked-by", "parent"],
        list: ["state", "label"],
        edit: ["title", "body-file", "milestone", "approve"],
        label: ["add", "remove"],
        assign: ["add", "remove"],
        block: ["by", "remove", "approve"],
        parent: ["to", "remove"],
      };
      const given = [...Object.keys(options.values), ...Object.keys(options.lists)];
      const action = id !== undefined && Object.hasOwn(allowed, id) ? id : undefined;
      const stray = given.filter((o) => !(action ? allowed[action]! : []).includes(o));

      if (stray.length > 0)
        return fail(
          `lth issue ${action ?? "<number>"} takes no ${stray.map((o) => `--${o}`).join(", ")}`,
          "lth help shows each action and its options",
        );

      // Writing an issue publishes: the orchestrating session's, never a task session's (ADR 0017); a new
      // one is left pending there for it (#119).
      if (action !== undefined && action !== "list" && action !== "create") refuseInTaskSession(process.cwd(), `lth issue ${action}`);

      if (id === "list" && number === undefined) return listIssues(trackerFor(process.cwd()), state, options.lists.label ?? []);

      if (id === "edit" && number !== undefined) {
        return editIssue(
          trackerFor(process.cwd()),
          number,
          { title, file, milestone },
          approve,
          process.cwd(),
          process.env.HOME || homedir(),
          subagent(adapterFor()),
        );
      }

      if (id === "label" && number !== undefined)
        return labelIssue(trackerFor(process.cwd()), number, options.lists.add ?? [], options.lists.remove ?? []);

      if (id === "assign" && number !== undefined)
        return assignIssue(trackerFor(process.cwd()), number, options.lists.add ?? [], options.lists.remove ?? []);

      if (id === "block" && number !== undefined)
        return blockIssue(trackerFor(process.cwd()), number, options.lists.by ?? [], options.lists.remove ?? [], approve, process.cwd());

      if (id === "parent" && number !== undefined)
        return parentIssue(trackerFor(process.cwd()), number, options.values.to, options.lists.remove ?? []);

      if (id === "edit" || id === "label" || id === "assign" || id === "block" || id === "parent")
        return fail(`which issue to ${id}?`, `lth issue ${id} <number>`);

      if (number !== undefined) return fail(`unexpected argument: ${number}`, "lth issue <number>");

      if (id === "create") {
        if (title === undefined || file === undefined)
          return fail("which title, and which text?", "lth issue create --title <t> --body-file <f>");

        return issueCreateFrom(trackerFor(process.cwd()), process.cwd(), process.env.HOME || homedir(), subagent(adapterFor()), {
          title,
          file,
          labels: options.lists.label ?? [],
          assignees: options.lists.assignee ?? [],
          blockedBy: options.lists["blocked-by"] ?? [],
          parent: options.values.parent,
          approve,
        });
      }

      if (id === undefined) return fail("which issue?", "lth issue <number>");

      const tracker = trackerFor(process.cwd());

      const read = screenedIssue(markIssue(tracker.fetchIssue(id), tracker.viewer()), process.cwd(), subagent(adapterFor()));
      const wiki = wikiIndex(process.cwd());

      // Its blockers, parent and children beside it; the project wiki's index and the language to
      // publish in, for the grill to read before any task is started.
      return read.data && typeof read.data === "object"
        ? { ...read, data: { ...read.data, ...relationsOf(tracker, id), ...(wiki ? { wiki } : {}), ...publishedLanguage(process.cwd()) } }
        : read;
    },
  },
  {
    name: "comment",
    usage: "lth comment <number> --body-file <file> [--mention <person>]... [--approve <hash>]",
    summary:
      "publish a comment: first the scanner and a preview of the exact text and who it notifies, then, with the approved hash, the post; --mention notifies a member by name, email, id or me (GitHub: by login)",
    values: ["body-file", "approve"],
    lists: ["mention"],
    positional: 1,
    run: ([id], options) => {
      const file = options.values["body-file"];

      if (id === undefined || file === undefined) return fail("which issue, and which text?", "lth comment <number> --body-file <file>");

      return commentFrom(trackerFor(process.cwd()), process.cwd(), process.env.HOME || homedir(), subagent(adapterFor()), {
        issue: id,
        file,
        mentions: options.lists.mention ?? [],
        approve: options.values.approve,
      });
    },
  },
  {
    name: "tools",
    usage: "lth tools test <github|clickup|tool:name> --issue <id>",
    summary: "prove a tracker adapter answers the contract (reading only) and, if it is read-only, that writing fails",
    values: ["issue"],
    positional: 2,
    run: ([action, name], options) => {
      if (action !== "test" || name === undefined)
        return fail("wrong arguments for tools", "lth tools test <github|clickup|tool:name> --issue <id>");

      return testAdapter(trackerNamed(name, process.cwd()), options.values.issue);
    },
  },
  {
    name: "setup",
    usage: SETUP_USAGE,
    summary:
      "propose the repo's config (tracker, forge, base branch, commands, worktree setup, local environment) from the repo itself, reading only; list the labels lathe uses that the tracker lacks, and with --create create them; show an AGENTS.md for a repo with no agent instructions and the agent's own file that imports it, and with --approve leave them on a branch for a pull request",
    values: ["body-file", "approve"],
    flags: ["create"],
    positional: 1,
    run: ([action], options) => {
      const create = options.flags.create === true;
      const { "body-file": file, approve } = options.values;

      if (action === "instructions" && file !== undefined && !create) {
        // What steers every later agent is written from the session the user talks to (ADR 0017).
        if (approve !== undefined) refuseInTaskSession(process.cwd(), "lth setup instructions --approve");

        return proposeInstructions(process.cwd(), process.env.HOME || homedir(), { file, approve });
      }

      const plain = file === undefined && approve === undefined;

      if (action === "detect" && !create && plain) return done(detect(process.cwd()));

      if (action !== "labels" || !plain) return fail("wrong arguments for setup", SETUP_USAGE);

      // Writing in the tracker is the orchestrating session's, as every other write there is (ADR 0017).
      if (create) refuseInTaskSession(process.cwd(), "lth setup labels --create");

      return setupLabels(trackerFor(process.cwd()), create);
    },
  },
  {
    name: "work",
    usage:
      "lth work start <issue> [--after <issue> | --apart] [--worktree | --here] | lth work open <issue> [--launcher subagent|tmux|print|background|external] | lth work move <issue> <state> [--way deliver|fix] [--approve <hash>] | lth work push [<issue>] [--force] [--approve <hash>] | lth work report [<issue>] | lth work send <issue> [--file <f> [--queued <id>]...] [--ci] | lth work wait <issue> [--timeout <s>] | lth work publish <issue> <n> [--approve <hash> | --reject --file <why>] | lth work close <issue> [--summary-file <f>] [--retro-file <f>] [--approve <hash>] | lth work done <issue> [--stop] | lth work drop <issue> --reason <text> [--approve <hash> [--stop]]",
    summary:
      "start a task (its branch, work file, state and event log, outside the repo; --after stacks it, --worktree gives it its own worktree, prepared with the repo's worktree.setup, --here takes the worktree and branch another tool made), open its agent session (external: only the text to start it with in that tool), move it (a task the review parked, by the way the user chose), end a task session at built with its report, send a task's session the user's answer or a CI failure caused by the change (it goes back to building) and wait for it there, publish or turn down a comment or issue its session left pending, push its branch through the scanner, after a preview of the texts of a wiki it keeps in a repo others may read (from the orchestrating session, naming a task in its worktree), close it after the merge (a split parent once every child is merged, with no pull request), remove its worktree (one another tool made is left to it), or drop a task given up, with its reason, through the user's OK",
    values: ["after", "summary-file", "retro-file", "approve", "launcher", "file", "timeout", "reason", "way"],
    flags: ["force", "worktree", "here", "apart", "ci", "reject", "stop"],
    lists: ["queued"],
    positional: 3,
    run: ([action, issue, state], options) => {
      const cwd = process.cwd();
      const home = process.env.HOME || homedir();
      const usage =
        "lth work start <issue> | lth work open <issue> | lth work move <issue> <state> | lth work push [<issue>] | lth work report [<issue>] | lth work send <issue> | lth work wait <issue> | lth work publish <issue> <n> | lth work close <issue> | lth work done <issue> | lth work drop <issue>";

      if (action === "start" && issue !== undefined && state === undefined) {
        const { worktree, apart, here } = options.flags;

        if (worktree === true && here === true)
          return fail("--worktree makes a worktree and --here takes this one: not both", `lth work start ${issue} --here`);

        return startTask(trackerFor(cwd), issue, cwd, options.values.after, worktree === true, apart === true, here === true);
      }

      if (action === "open" && issue !== undefined && state === undefined) {
        const launcher = options.values.launcher;

        if (launcher !== undefined && !isLauncher(launcher))
          return fail(`unknown launcher: ${launcher}`, "use subagent, tmux, print, background or external");

        return done(openTask(adapterFor(), repoIdentity(cwd).id, issue, launcher));
      }

      if (action === "done" && issue !== undefined && state === undefined)
        return done(removeWorktree(cwd, repoIdentity(cwd).id, issue, adapterFor(), options.flags.stop === true));

      if (action === "send" && issue !== undefined && state === undefined)
        return sendTo(() => forgeFor(cwd), adapterFor(), cwd, issue, {
          file: options.values.file,
          ci: options.flags.ci === true,
          queued: options.lists.queued ?? [],
        });

      if (action === "wait" && issue !== undefined && state === undefined) {
        const timeout = Number(options.values.timeout ?? 1800);

        if (!Number.isFinite(timeout) || timeout < 0) return fail("--timeout takes seconds", `lth work wait ${issue} --timeout 1800`);

        return waitFor(cwd, issue, timeout);
      }

      if (action === "publish" && issue !== undefined && state !== undefined)
        return publishPending(() => trackerFor(cwd), adapterFor(), cwd, home, subagent(adapterFor()), issue, state, {
          approve: options.values.approve,
          reject: options.flags.reject === true ? (options.values.file ?? "") : undefined,
        });

      if (action === "move" && issue !== undefined && state !== undefined)
        return moveCommand(issue, state, cwd, () => trackerFor(cwd), options.values.approve, options.values.way);

      if (action === "push" && state === undefined) {
        refuseInTaskSession(cwd, "lth work push");

        return pushTask(cwd, home, options.flags.force === true, issue, {
          forge: forgeHere(cwd),
          ask: subagent(adapterFor()),
          approve: options.values.approve,
        });
      }

      if (action === "report" && state === undefined) return reportTask(cwd, issue, forgeHere(cwd));

      if (action === "drop" && issue !== undefined && state === undefined) {
        refuseInTaskSession(cwd, "lth work drop");

        return dropTask(cwd, issue, options.values.reason ?? "", options.values.approve, options.flags.stop === true);
      }

      if (action === "close" && issue !== undefined && state === undefined) {
        refuseInTaskSession(cwd, "lth work close");

        const tracker = trackerFor(cwd);
        const opts = { file: options.values["summary-file"], approve: options.values.approve, retro: options.values["retro-file"] };

        return closeTask(forgeFor(cwd), tracker, issue, opts, cwd, home, subagent(adapterFor()));
      }

      return fail("wrong arguments for work", usage);
    },
  },
  {
    name: "status",
    usage: "lth status [--local] [--wait [--timeout <s>]]",
    summary:
      "every task at a glance: its state, worktree (external when another tool made it), pull request, CI, the open issues that block it and whether it waits for the user; --local skips the forge and the tracker; --wait returns once a task waits for the user with something new (built, blocked, an open decision, a preview, a permission prompt, a window gone or quiet for 20 minutes, its pull request merged or closed) and notifies them, naming its window or session",
    flags: ["local", "wait"],
    values: ["timeout"],
    run: (_args, options) => {
      const cwd = process.cwd();
      const { id } = repoIdentity(cwd);

      if (options.flags.wait) {
        const timeout = Number(options.values.timeout ?? 1800);

        if (!Number.isFinite(timeout) || timeout < 0) return fail("--timeout takes seconds", "lth status --wait --timeout 1800");

        return waitStatus(id, { timeout }, () => forgeFor(cwd));
      }

      return done(board(options.flags.local ? undefined : forgeFor(cwd), id, options.flags.local ? undefined : () => trackerFor(cwd)));
    },
  },
  {
    name: "run",
    usage: "lth run <parent> [--next]",
    summary:
      "a split feature's plan, reading only (ADR 0020, way 2): its parent's open children in dependency order, each with the branch it stacks on (the child that blocks it, or the base) and its task's state, and which are stopped by a blocked child; --next names the child to start next and its lth work start command, or why the run stops",
    flags: ["next"],
    positional: 1,
    run: ([parent], options) => {
      if (parent === undefined) return fail("give the parent issue", "lth run <parent> [--next]");

      const cwd = process.cwd();

      return runPlan(trackerFor(cwd), repoIdentity(cwd).id, parent, gitFacts(cwd).base, options.flags.next === true);
    },
  },
  {
    name: "decisions",
    usage: "lth decisions [--accept <issue> <id>...]",
    summary:
      "the queued decisions of every task not done, each with its id, its task and the proposal it goes on with, to bring the user together (reads only); --accept records the user's acceptance of a task's queued decisions, by id, and sends nothing to its session",
    values: ["accept"],
    // The ids the user accepts, with --accept; without it, the command refuses any.
    positional: 64,
    run: (args, options) => {
      const cwd = process.cwd();

      if (options.values.accept !== undefined) return acceptDecisions(cwd, options.values.accept, args);

      if (args.length > 0) return fail("lth decisions takes no arguments without --accept", "lth decisions --accept <issue> <id>...");

      return done(listDecisions(repoIdentity(cwd).id));
    },
  },
  {
    name: "metrics",
    usage: "lth metrics [<issue>]",
    summary:
      "a task's time in each state, judge and review rounds and their time, CI waits, fix loops and each finding's outcome, from its event log; with no issue, their totals over the repo's closed tasks with the false-positive rate (no tokens or cost yet)",
    positional: 1,
    run: ([issue]) => metricsCommand(repoIdentity(process.cwd()).id, issue),
  },
  {
    name: "judge",
    usage: "lth judge <issue> | lth judge criteria <issue> [--accept <n,n>]",
    summary:
      "the judge (ADR 0012): a verdict per criterion from a clean-context subagent that runs the tests again, sealed with HEAD; or the light pass that flags vague criteria before a task is aligned",
    values: ["accept"],
    positional: 2,
    run: ([first, second], options) => {
      const cwd = process.cwd();

      if (first === "criteria" && second !== undefined) {
        const accept = (options.values.accept ?? "")
          .split(",")
          .filter((n) => n.trim() !== "")
          .map((n) => Number(n));

        if (accept.some((n) => !Number.isInteger(n) || n < 1))
          return fail("--accept takes criterion numbers", "lth judge criteria <issue> --accept 2,3");

        return checkCriteria(trackerFor(cwd), second, cwd, subagent(adapterFor()), accept);
      }

      if (first !== undefined && first !== "criteria" && second === undefined) return judgeTask(trackerFor(cwd), adapterFor(), first, cwd);

      return fail("wrong arguments for judge", "lth judge <issue> | lth judge criteria <issue> [--accept <n,n>]");
    },
  },
  {
    name: "test",
    usage: "lth test <issue>",
    summary:
      "runs the repo's whole test command (commands.test) in the task's checkout and records its HEAD, exit code and summary outside the repo; the judge takes a green run on the HEAD it judges as the suite passing (ADR 0021)",
    positional: 1,
    run: ([issue]) => (issue === undefined ? fail("lth test needs an issue", "lth test <issue>") : testTask(issue, process.cwd())),
  },
  {
    name: "env",
    usage: "lth env up [<issue>] | lth env status [<issue>] | lth env down [<issue>] | lth env reset [<issue>]",
    summary:
      "the repo's app on this machine, from its env.* settings, in the task's checkout: up starts env.up in the background and waits for env.status up to env.timeout, status says whether it is up and what test data there is, down stops it and reset puts its test data back; nothing aimed at a host that is not local runs",
    positional: 2,
    run: ([action, issue]) => envCommand(action, issue, process.cwd()),
  },
  {
    name: "capture",
    usage: "lth capture <issue> <path> --name <what-it-shows> [--width <px>] [--scheme light|dark]",
    summary:
      "a screenshot of a page of the task's running app (env.url, bring it up first with lth env up), taken with this machine's Playwright in a headless Chromium that reaches this machine only, 1280 px wide and light unless --width (320 to 3840) and --scheme say otherwise, and kept in the task's folder; the same name takes it again",
    values: ["name", "width", "scheme"],
    positional: 2,
    run: ([issue, path], options) =>
      issue === undefined || path === undefined
        ? fail("which issue, and which page?", "lth capture <issue> <path> --name <what-it-shows>")
        : capture(issue, path, options.values.name, process.cwd(), options.values),
  },
  {
    name: "check",
    usage: "lth check <issue> --flow <file>",
    summary:
      "walks a flow (a YAML file: its name and its steps, from goto, click, fill, expect, screenshot and view, which sets the width and colour scheme) in the task's running app, with this machine's Playwright in a headless Chromium that reaches this machine only, and records its steps, screenshots, console errors and failed requests in the task's folder and evidence (ADR 0038)",
    values: ["flow"],
    positional: 1,
    run: ([issue], { values: { flow } }) =>
      issue === undefined || flow === undefined
        ? fail("which issue, and which flow?", "lth check <issue> --flow <file>")
        : checkFlow(issue, flow, process.cwd()),
  },
  {
    name: "review",
    usage: 'lth review <issue> [--all | --lens code|security|ui] [--declined "<id>=<why>; ..."]',
    summary:
      "the review (ADR 0013): a clean-context reviewer that reads the change through one lens, its findings kept only when their quotes are in the code, sealed with HEAD; without --lens, the change's risk tier, why and the lenses it asks for (none for documentation only, code for tier 1, code and security for tier 2, and ui with any tier when the change touches ui.paths), running none; --all runs those lenses at once, on the same commit (#176)",
    values: ["lens", "declined"],
    flags: ["all"],
    positional: 1,
    run: ([issue], options) => {
      const lens = options.values.lens ?? "";
      const cwd = process.cwd();

      if (issue === undefined) return fail("which issue?", "lth review <issue> [--lens code|security|ui]");

      if (options.flags.all === true && lens !== "")
        return fail(
          "--all runs every lens the tier names: no --lens with it",
          `lth review ${issue} --all, or lth review ${issue} --lens ${lens}`,
        );

      if (options.flags.all === true) return reviewAll(trackerFor(cwd), issue, cwd, forgeHere(cwd), options.values.declined, process.env);

      if (lens === "" && options.values.declined === undefined) return reviewPlan(trackerFor(cwd), issue, cwd, forgeHere(cwd));

      if (!isLens(lens)) return fail("which lens?", "lth review <issue> --lens code|security|ui");

      return reviewTask(
        trackerFor(cwd),
        adapterFor(),
        issue,
        lens,
        cwd,
        parseDeclined(options.values.declined),
        process.env,
        forgeHere(cwd),
      );
    },
  },
  {
    name: "pr",
    usage:
      "lth pr create [<issue>] --title <t> --body-file <f> [--draft] [--reviewer <login>]... [--approve <hash>] | lth pr edit [<issue>] [--title <t>] [--body-file <f>] [--approve <hash>] | lth pr ready [<issue>] [--reviewer <login>]... [--approve <hash>] | lth pr checks [<issue>] [--wait] [--timeout <s>] [--missing-after <s>] [--rerun]",
    summary:
      "open the task's pull request in the repo's template, or else lathe's pull request shape, first as a preview of the exact text and the reviewers it could have, then with the approved hash; edit changes the open one's title or description the same way, and ready turns a draft ready for review and asks its reviewers; or its CI, typed (green, failing, pending, missing, none), a failure with where its base stands and its likely cause; --rerun starts a failure's failed jobs again, once per commit",
    values: ["title", "body-file", "approve", "timeout", "missing-after"],
    lists: ["reviewer"],
    flags: ["draft", "wait", "rerun"],
    positional: 2,
    run: ([action, issue], options) => {
      const cwd = process.cwd();
      const reviewers = options.lists.reviewer;

      if (reviewers && action !== "create" && action !== "ready")
        return fail(`lth pr ${action ?? ""} takes no --reviewer`, "lth pr ready [<issue>] --reviewer <login>");

      if (action === "ready") {
        refuseInTaskSession(cwd, "lth pr ready");

        return readyPr(forgeFor(cwd), trackerFor(cwd), { issue, reviewers, approve: options.values.approve }, cwd);
      }

      if (action === "create") {
        refuseInTaskSession(cwd, "lth pr create");

        const title = options.values.title;
        const file = options.values["body-file"];

        if (title === undefined || file === undefined)
          return fail("which title, and which description?", "lth pr create --title <t> --body-file <f>");

        const opts = {
          title,
          file,
          draft: options.flags.draft === true,
          reviewers,
          approve: options.values.approve,
          attribution: adapterFor().attribution,
          issue,
        };

        return createPr(forgeFor(cwd), trackerFor(cwd), opts, cwd, process.env.HOME || homedir(), subagent(adapterFor()));
      }

      if (action === "edit") {
        refuseInTaskSession(cwd, "lth pr edit");

        const opts = {
          title: options.values.title,
          file: options.values["body-file"],
          approve: options.values.approve,
          attribution: adapterFor().attribution,
          issue,
        };

        return editPr(forgeFor(cwd), trackerFor(cwd), opts, cwd, process.env.HOME || homedir(), subagent(adapterFor()));
      }

      if (action === "checks") {
        const timeout = Number(options.values.timeout ?? 1800);

        const missingAfter = Number(options.values["missing-after"] ?? 600);

        if (!Number.isFinite(timeout) || timeout <= 0) return fail("--timeout takes seconds", "lth pr checks --wait --timeout 1800");

        if (!Number.isFinite(missingAfter) || missingAfter <= 0)
          return fail("--missing-after takes seconds", "lth pr checks --wait --missing-after 600");

        return prChecks(forgeFor(cwd), cwd, {
          issue,
          wait: options.flags.wait === true,
          timeout,
          missingAfter,
          rerun: options.flags.rerun === true,
        });
      }

      return fail(
        "wrong arguments for pr",
        "lth pr create --title <t> --body-file <f> | lth pr edit [<issue>] [--title <t>] [--body-file <f>] | lth pr ready [<issue>] | lth pr checks [<issue>] [--wait]",
      );
    },
  },
  {
    name: "vault",
    usage: VAULT_USAGE,
    summary:
      "the project wiki, in the repo or outside it (vault.place): its schema written once, its health check (pages with no source, index mismatches and broken links, exit 3 on any; sources no page links, apart), a task's note in its branch when the wiki is in the repo, a page written after its preview with its source, index line and log line, or a source that is not a task added to raw/, all through the scanner",
    values: ["body-file", "summary", "source", "approve", "kind", "retro-file"],
    positional: 2,
    run: (args, options) => vaultCommand(args, options, process.cwd(), process.env.HOME || homedir()),
  },
  {
    name: "resume",
    usage: "lth resume [<issue>]",
    summary:
      "a task's state, criteria, evidence and next step, and whether its change touches the interface (ui.paths); the task of the current branch when no issue is given",
    positional: 1,
    run: ([issue]) => resumeTask(issue, process.cwd()),
  },
  {
    name: "install",
    usage: "lth install [--agent <name>]",
    summary:
      "install lathe's agent integration at user level (the read hook with its git guard, run from a stable copy of this checkout's last commit, and the skills), backing up the agent's settings first, and put lth in ~/.local/bin, running that copy",
    values: ["agent"],
    run: (_args, options) => done(install(adapterFor(options.values.agent))),
  },
  {
    name: "uninstall",
    usage: "lth uninstall [--agent <name>]",
    summary: "remove lathe's agent integration, leaving the agent's settings as they were, and the lth that install put in ~/.local/bin",
    values: ["agent"],
    run: (_args, options) => done(uninstall(adapterFor(options.values.agent))),
  },
  {
    name: "version",
    usage: "lth version",
    summary: "the version of lathe that runs, its commit and folder, and the checkout or clone it was installed from",
    run: () => done(version()),
  },
  {
    name: "update",
    usage: "lth update [--to <vX.Y.Z>] [--approve <hash>]",
    summary:
      "move the installer's clone to the latest release, or --to one (down included), then install it: first the preview, with the changelog in between, then, with the approved hash, the move",
    values: ["to", "approve"],
    run: (_args, options) => done(update({ to: options.values.to, approve: options.values.approve })),
  },
  {
    name: "doctor",
    usage: "lth doctor",
    summary: "lathe's health on this machine and whether this repo is ready, apart",
    run: () => {
      const data = { health: health(), readiness: readiness(process.cwd()), notes: notes(process.cwd()) };

      if (!data.health.every((c) => c.ok)) return fail("lathe cannot run here", "fix the failed health checks", data);

      if (!data.readiness.every((c) => c.ok)) return act("this repo is not ready", readinessHint(), data);

      return done(data);
    },
  },
];

function main(argv: string[]): Result {
  // The hook answers in the agent's own format and fails closed: it never returns here.
  if (argv[0] === "hook" && argv[1] === "session-start") runSessionStart(process.env.LTH_AGENT);

  if (argv[0] === "hook" && argv[1] === "pre-compact") runPreCompact(process.env.LTH_AGENT);

  if (argv[0] === "hook" && argv[1] === "stop") runStop(process.env.LTH_AGENT);

  if (argv[0] === "hook" && argv[1] === "prompt-submit") runPromptSubmit(process.env.LTH_AGENT);

  if (argv[0] === "hook" && argv[1] === "tool-call") runToolCall(process.env.LTH_AGENT);

  if (argv[0] === "hook" && (argv[1] === "permission-request" || argv[1] === "notification")) runAsk(argv[1], process.env.LTH_AGENT);

  if (argv[0] === "hook") runHook(argv[1], process.env.LTH_AGENT);

  const [name = "help", ...args] = argv;
  const command = commands.find((c) => c.name === name);

  if (!command) return fail(`unknown command: ${name}`, "run lth help for the commands");

  try {
    const options = command.raw
      ? { positional: args, values: Object.create(null), flags: Object.create(null), lists: Object.create(null) }
      : parseOptions(args, { usage: command.usage, values: command.values ?? [], flags: command.flags ?? [], lists: command.lists ?? [] });

    if (!command.raw && options.positional.length > (command.positional ?? 0)) {
      return fail(`unexpected argument: ${options.positional[command.positional ?? 0]}`, command.usage);
    }

    return command.run(options.positional, options);
  } catch (e) {
    if (e instanceof LthError)
      return { ok: false, code: e.code, error: e.message, hint: e.hint, ...(e.data !== undefined ? { data: e.data } : {}) };

    return fail(e instanceof Error ? e.message : String(e), "this is a bug in lth: report it with the command you ran");
  }
}

const result = main(process.argv.slice(2));
const notice = movedNotice();

emit(notice ? { ...result, notice } : result);
