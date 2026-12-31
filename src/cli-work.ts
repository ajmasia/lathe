/** The `lth work` command: a task's start, moves, sessions, delivery, handover and end. */
import { homedir } from "node:os";
import { adapterFor } from "./agent/index.ts";
import type { Command } from "./cli.ts";
import type { Forge } from "./contract.ts";
import { closeTask } from "./deliver-close.ts";
import { pushTask } from "./deliver-push.ts";
import { handOver } from "./handover.ts";
import { acceptTexts, takeTask } from "./handover-take.ts";
import { repoIdentity } from "./identity.ts";
import { publishPending } from "./orchestrate-publish.ts";
import { sendTo, waitFor } from "./orchestrate-send.ts";
import { done, fail, LthError } from "./output.ts";
import { refuseInTaskSession, reportTask } from "./sessions.ts";
import { subagent } from "./subagent.ts";
import { forgeFor, trackerFor } from "./trackers/index.ts";
import { dropTask, moveCommand, startTask } from "./work.ts";
import { isLauncher, openTask, removeWorktree } from "./worktree.ts";

/** The repo's forge, which names the base the lenses read from; none for a repo without one: what it says is then an estimate. */
export function forgeHere(cwd: string): Forge | undefined {
  try {
    return forgeFor(cwd);
  } catch (e) {
    if (e instanceof LthError) return undefined;

    throw e;
  }
}

export const workCommand: Command = {
  name: "work",
  usage:
    "lth work start <issue> [--after <issue> | --apart] [--worktree | --here] | lth work open <issue> [--launcher subagent|tmux|print|background|external] | lth work move <issue> <state> [--way deliver|fix] [--approve <hash>] | lth work push [<issue>] [--force] [--approve <hash>] | lth work report [<issue>] | lth work send <issue> [--file <f> [--queued <id>]...] [--ci] | lth work wait <issue> [--timeout <s>] | lth work publish <issue> <n> [--approve <hash> | --reject --file <why>] | lth work close <issue> [--summary-file <f>] [--retro-file <f>] [--approve <hash>] | lth work done <issue> [--stop] | lth work drop <issue> --reason <text> [--approve <hash> [--stop]] | lth work handover <issue> [--force] [--approve <hash>] | lth work take <issue> [<comment>] [--worktree] [--approve <hash>] | lth work accept <issue> [<comment>] [--approve <hash> | --reject]",
  summary:
    "start a task (its branch, work file, state and event log, outside the repo; --after stacks it, --worktree gives it its own worktree, prepared with the repo's worktree.setup, --here takes the worktree and branch another tool made), open its agent session (external: only the text to start it with in that tool), move it (a task the review parked, by the way the user chose), end a task session at built with its report, send a task's session the user's answer or a CI failure caused by the change (it goes back to building) and wait for it there, publish or turn down a comment or issue its session left pending, push its branch through the scanner, after a preview of the texts of a wiki it keeps in a repo others may read (from the orchestrating session, naming a task in its worktree), close it after the merge (a split parent once every child is merged, with no pull request), remove its worktree (one another tool made is left to it), drop a task given up, with its reason, through the user's OK, hand a task over to another machine or person (its criteria with their evidence, decisions, next step, branch and commit published on its issue through the scanner and the preview, and the branch pushed; it is not built here until taken back), take one up from its handover, or back, through the user's OK, or accept an agreement by someone else for a task, or stop counting it (ADR 0047)",
  values: ["after", "summary-file", "retro-file", "approve", "launcher", "file", "timeout", "reason", "way"],
  flags: ["force", "worktree", "here", "apart", "ci", "reject", "stop"],
  lists: ["queued"],
  positional: 3,
  run: ([action, issue, state], options) => {
    const cwd = process.cwd();
    const home = process.env.HOME || homedir();
    const usage =
      "lth work start <issue> | lth work open <issue> | lth work move <issue> <state> | lth work push [<issue>] | lth work report [<issue>] | lth work send <issue> | lth work wait <issue> | lth work publish <issue> <n> | lth work close <issue> | lth work done <issue> | lth work drop <issue> | lth work handover <issue> | lth work take <issue> | lth work accept <issue>";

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

    if (action === "handover" && issue !== undefined && state === undefined)
      return handOver(trackerFor(cwd), cwd, home, subagent(adapterFor()), issue, {
        approve: options.values.approve,
        force: options.flags.force === true,
        forge: forgeHere(cwd),
      });

    if (action === "take" && issue !== undefined)
      return takeTask(trackerFor(cwd), cwd, subagent(adapterFor()), issue, {
        approve: options.values.approve,
        worktree: options.flags.worktree === true,
        comment: state,
      });

    if (action === "accept" && issue !== undefined)
      return acceptTexts(trackerFor(cwd), cwd, subagent(adapterFor()), issue, {
        comment: state,
        approve: options.values.approve,
        reject: options.flags.reject === true,
      });

    return fail("wrong arguments for work", usage);
  },
};
