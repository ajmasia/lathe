import { LthError } from "../output.ts";
import type { AgentAdapter } from "./adapter.ts";
import { claude } from "./claude.ts";

const adapters: Record<string, AgentAdapter> = { claude };

/** The adapter for an agent by name; only Claude Code for now (ADR 0009). */
export function adapterFor(name = "claude"): AgentAdapter {
  if (!Object.hasOwn(adapters, name)) {
    throw new LthError(`unknown agent: ${name}`, `use one of: ${Object.keys(adapters).join(", ")}`);
  }

  return adapters[name]!;
}
