import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import type { AgentAdapter, HookAnswer } from "./agent/adapter.ts";
import { adapterFor } from "./agent/index.ts";
import { commitMessageProblem } from "./commitmsg.ts";
import { recordEvent } from "./events.ts";
import { gitGuardProblem } from "./gitguard.ts";
import { judge, RECOVER } from "./guard.ts";
import { allowedReads, allowGuard, allowHint } from "./guard-allow.ts";
import { checkOutbound, ScanError } from "./outbound.ts";
import { settingsProblem } from "./settings.ts";
import { isLthOwned } from "./task.ts";
import { recordTurn } from "./worktree-wake.ts";

const FAILED = "Recover: run lth doctor to see what is wrong; until it is fixed, ask the user to do this step.";

/** The account's home from the system's user database: a moved HOME does not hide the real one. */
function accountHome(): string {
  try {
    return userInfo().homedir;
  } catch {
    return "";
  }
}

const OUTBOUND_RECOVER =
  "Recover: take it out (git restore --staged <file>, or amend the commit) and run the command again; if it is meant to be published, add the exact text as a line of ~/.config/lathe/scanner/allow.";

/** Records a scanner failure in the repo's event log, and says where (or that it could not). */
function logFailure(cwd: string, why: string): string {
  try {
    return ` Recorded in ${recordEvent(cwd, { event: "scanner-failed", error: why })}.`;
  } catch {
    return " It could not be recorded either.";
  }
}

/**
 * The outbound check on a shell command's git commits and pushes (ADR 0003). A finding denies; when
 * the scanner itself fails, the command goes ahead with a warning the user sees and an event in the
 * repo's log, never in silence. Without the user's lists, not yet in lathe's settings folder, it denies (ADR 0044).
 */
function outbound(adapter: AgentAdapter, command: string, cwd: string, home: string): HookAnswer {
  // Asked first: the scan then either has the user's lists or is known to lack them.
  const unsettled = settingsProblem();

  try {
    const results = checkOutbound(command, cwd, home);
    const findings = results.flatMap((r) => r.findings.map((f) => ({ ...f, action: r.action })));

    if (findings.length > 0) {
      const list = findings.map((f) => `${f.kind} in ${f.where}`).join("; ");

      return adapter.deny(`This git ${findings[0]!.action} would publish ${list}. ${OUTBOUND_RECOVER}`);
    }

    const truncated = results.find((r) => r.truncated);

    if (truncated) {
      recordEvent(truncated.dir, { event: "scanner-partial", action: truncated.action });

      return adapter.warn(
        `lathe's outbound scanner checked only the newest unpushed commits of this ${truncated.action}; the rest went unchecked.`,
      );
    }

    return adapter.allow();
  } catch (e) {
    if (unsettled)
      return adapter.deny(`lathe's outbound scanner cannot read the user's lists: ${unsettled.message}. Recover: ${unsettled.hint}`);

    const why = e instanceof Error ? e.message.split("\n")[0]! : String(e);

    return adapter.warn(
      `WARNING: lathe's outbound scanner failed (${why}), so this command goes ahead unchecked.${logFailure(e instanceof ScanError ? e.dir : cwd, why)}`,
    );
  }
}

/** The git guard (ADR 0029): against accidents only, so what it cannot read goes through. */
function gitGuard(command: string, cwd: string): string | undefined {
  try {
    return gitGuardProblem(command, cwd);
  } catch {
    return undefined;
  }
}

/** A commit message's shape (#33): a check of style, so a failure of its own lets the command through. */
function messageStyle(command: string, cwd: string): string | undefined {
  try {
    return commitMessageProblem(command, cwd);
  } catch {
    return undefined;
  }
}

function answer(result: HookAnswer): never {
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}

/**
 * The hook's answer to one tool call the agent is about to make: the read guard, lth's own files, the
 * git guard, a commit message's shape and the outbound scanner. An error is thrown: the caller denies the call.
 */
export function preTool(adapter: AgentAdapter, input: unknown): HookAnswer {
  const event = adapter.hookEvent(input);
  const homes = new Set([process.env.HOME || homedir(), accountHome()].filter(Boolean));
  const where = { cwd: event.cwd, agent: adapter.credentialFiles, env: process.env };

  const judged = (allow?: string[]) => {
    for (const home of homes) {
      const reason = judge(event.request, { ...where, home, allow });

      if (reason) return reason;
    }

    return undefined;
  };

  // The user's list is read only for what would be denied without it, and lets a tool that writes nothing through.
  if (judged()) {
    const allowed = allowedReads();
    const reason = judged(event.writes?.length ? undefined : allowed.paths);

    if (reason) return adapter.deny(`This would read ${reason}. ${RECOVER}${allowHint(allowed)}`);
  }

  const settings = allowGuard(
    { command: event.request.kind === "command" ? event.request.command : undefined, writes: event.writes },
    { ...where, home: process.env.HOME || homedir() },
  );

  if (settings) return adapter.deny(settings);

  if (event.writes?.some((path) => isLthOwned(path, event.cwd))) {
    return adapter.deny(
      "Only lth writes a task's state and event logs. Recover: edit the task's work.md; move the task with lth work move <issue> <state>.",
    );
  }

  if (event.request.kind !== "command") return adapter.allow();

  const problem = gitGuard(event.request.command, event.cwd) ?? messageStyle(event.request.command, event.cwd);

  if (problem) return adapter.deny(problem);

  return outbound(adapter, event.request.command, event.cwd, process.env.HOME || homedir());
}

/** A tool call shows its session works, however its turn started (ADR 0035); a failure here never decides the call. */
function works(adapter: AgentAdapter, input: unknown): void {
  try {
    const pid = Number(adapter.agentSession());

    if (pid > 0) recordTurn(adapter.hookEvent(input).cwd, pid, false, adapter.callEvent(input));
  } catch {
    // The record stays as it was: the call is judged all the same.
  }
}

/**
 * The read hook. It fails closed: any error, its own included, denies the call (ADR 0003); the agent
 * registers it so that a crash or a timeout blocks too.
 */
export function runHook(kind: string | undefined, agent?: string): never {
  let adapter: AgentAdapter;

  try {
    adapter = adapterFor(agent);
  } catch {
    process.stderr.write(`lathe's read hook does not know the agent ${agent}. ${FAILED}\n`);
    process.exit(2);
  }

  const failed = (why: string) => adapter.deny(`lathe's read hook could not check this call (${why}), so it is denied. ${FAILED}`);

  process.on("uncaughtException", (e) => answer(failed(e.message)));

  try {
    if (kind !== "pre-tool") return answer(failed(`unknown hook ${kind}`));

    const input: unknown = JSON.parse(readFileSync(0, "utf8"));

    works(adapter, input);

    return answer(preTool(adapter, input));
  } catch (e) {
    return answer(failed(e instanceof Error ? e.message.split("\n")[0]! : String(e)));
  }
}
