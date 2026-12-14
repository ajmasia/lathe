import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import type { AgentAdapter, HookAnswer } from "./agent/adapter.ts";
import { adapterFor } from "./agent/index.ts";
import { judge, RECOVER } from "./guard.ts";

const FAILED = "Recover: run lth doctor to see what is wrong; until it is fixed, ask the user to do this step.";

/** The account's home from the system's user database: a moved HOME does not hide the real one. */
function accountHome(): string {
  try {
    return userInfo().homedir;
  } catch {
    return "";
  }
}

function answer(result: HookAnswer): never {
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exit(result.exitCode);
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

    const event = adapter.hookEvent(JSON.parse(readFileSync(0, "utf8")));
    const homes = new Set([process.env.HOME || homedir(), accountHome()].filter(Boolean));
    let reason: string | undefined;

    for (const home of homes) reason ??= judge(event.request, { home, cwd: event.cwd, agent: adapter.credentialFiles, env: process.env });

    return answer(reason ? adapter.deny(`This would read ${reason}. ${RECOVER}`) : adapter.allow());
  } catch (e) {
    return answer(failed(e instanceof Error ? e.message.split("\n")[0]! : String(e)));
  }
}
