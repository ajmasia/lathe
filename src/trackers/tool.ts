import { spawnSync } from "node:child_process";
import type { Capabilities, Operation, RawIssue, Response, Tracker } from "../contract.ts";
import { LthError } from "../output.ts";

/**
 * An external adapter on the tracker contract (ADR 0005): the executable `lth-tool-<name>` on PATH,
 * one JSON request on stdin and one JSON answer on stdout per operation. Only that process gets any
 * credential it needs; lathe passes none.
 */
export function toolTracker(name: string, env: NodeJS.ProcessEnv = process.env): Tracker {
  const command = `lth-tool-${name}`;
  let capabilities: Capabilities | undefined;

  const call = (op: Operation, args: Record<string, string> = {}): unknown => {
    const r = spawnSync(command, [], { env, input: JSON.stringify({ op, args }), encoding: "utf8", timeout: 30_000 });

    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw new LthError(
        `${command} not found on PATH`,
        `install the adapter as an executable named ${command} on PATH, then run lth again`,
      );
    }

    if (r.error) throw new LthError(`${command} did not answer: ${r.error.message}`, `run ${command} by hand to see what is wrong`);

    let answer: Response;

    try {
      answer = JSON.parse(r.stdout) as Response;
    } catch {
      throw new LthError(
        `${command} answered something that is not the contract (not JSON)`,
        "fix the adapter: it must write one JSON answer on stdout",
      );
    }

    if (answer === null || typeof answer !== "object" || typeof answer.ok !== "boolean") {
      throw new LthError(
        `${command} answered something that is not the contract (no ok field)`,
        "fix the adapter: answer {ok, data} or {ok, error}",
      );
    }

    if (!answer.ok) {
      const error = String(answer.error);

      throw new LthError(
        `${command}: ${error}`,
        answer.notFound ? "check the id" : `see ${command}'s own documentation`,
        answer.notFound ? 3 : 1,
      );
    }

    return answer.data;
  };

  const caps = () => {
    capabilities ??= call("capabilities") as Capabilities;

    return capabilities;
  };

  return {
    name: `tool:${name}`,

    get readOnly() {
      return caps().readOnly === true;
    },

    viewer() {
      return String(call("viewer"));
    },

    fetchIssue(id) {
      return call("issue.fetch", { id }) as RawIssue;
    },

    /** Sent to the adapter even when it says it is read-only: `lth tools test` proves the adapter itself refuses. */
    comment(id, body) {
      return { url: String((call("issue.comment", { id, body }) as { url: unknown }).url) };
    },
  };
}
