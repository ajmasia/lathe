import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter } from "./agent/adapter.ts";
import { flatten } from "./others.ts";

/** Asks a clean-context subagent with no tools: instructions as its system prompt, the task on stdin, its answer back. */
export type Ask = (system: string, input: string) => string;

/**
 * Well under the two minutes an agent's shell tool gives a command by default: lth must give up
 * first, so the agent still gets the safe line and the warning instead of a killed command.
 */
export const TIMEOUT_MS = 90_000;

/**
 * The security subagent of ADR 0003, started through the agent adapter with no tools; the adapter
 * keeps the user's own instructions out, and an empty folder keeps any project's out. Any failure
 * throws with a short reason.
 */
export function subagent(adapter: AgentAdapter, env: NodeJS.ProcessEnv = process.env): Ask {
  return (system, input) => {
    const [command, ...args] = adapter.subagentCommand({ system, tools: [] });
    const cwd = mkdtempSync(join(tmpdir(), "lth-subagent-"));

    try {
      const r = spawnSync(command!, args, {
        cwd,
        env,
        input,
        encoding: "utf8",
        timeout: Number(env.LTH_SUBAGENT_TIMEOUT_MS) || TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      });

      if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new Error(`${command} is not on PATH`);

      if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") throw new Error("it did not answer in time");

      if (r.error) throw new Error(`it did not answer (${r.error.message})`);

      if (r.status !== 0) throw new Error(`it exited with ${r.status}: ${flatten(r.stderr || r.stdout, 120)}`);

      if (r.stdout.trim() === "") throw new Error("it answered nothing");

      return r.stdout;
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

/** The JSON object in a subagent's answer, which may come wrapped in prose or a code fence. */
export function answerObject(answer: string): Record<string, unknown> {
  const start = answer.indexOf("{");
  const end = answer.lastIndexOf("}");

  if (start < 0 || end < start) throw new Error("its answer holds no JSON object");

  let value: unknown;

  try {
    value = JSON.parse(answer.slice(start, end + 1));
  } catch {
    throw new Error("its answer is not valid JSON");
  }

  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("its answer is not a JSON object");

  return value as Record<string, unknown>;
}

export const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
