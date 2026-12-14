import type { ReadRequest } from "../guard.ts";

export interface InstallReport {
  /** The agent settings file lathe changed. */
  settings: string;
  /** Where the settings were copied before the change, or undefined when nothing changed. */
  backup?: string;
  changed: boolean;
}

export interface Status {
  ok: boolean;
  detail: string;
}

/** A tool call as the read hook sees it: what it would read, and from where. */
export interface HookEvent {
  request: ReadRequest;
  cwd: string;
}

/** The answer the agent expects from a hook. */
export interface HookAnswer {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** The thin boundary between lathe and one agent (ADR 0009). Only adapters name an agent's tools or files. */
export interface AgentAdapter {
  name: string;
  capabilities: { hooks: boolean; subagent: boolean; otherModel: boolean; session: boolean };
  /** The agent's own credential files, absolute or home-relative: the read hook denies them too. */
  credentialFiles: string[];
  install(): InstallReport;
  uninstall(): InstallReport;
  /** Whether the read hook is installed and will run (an organisation may allow only its own hooks). */
  hookStatus(): Status;
  /** Whether a network sandbox contains the agent. */
  sandboxStatus(): Status;
  /** The agent's hook input as a read request; throws on input it cannot read. */
  hookEvent(input: unknown): HookEvent;
  allow(): HookAnswer;
  deny(reason: string): HookAnswer;
  /** The command that starts a clean-context subagent with only these tools. */
  subagentCommand(spec: { prompt: string; tools: string[]; model?: string }): string[];
  /** The command that starts an interactive session with a first message. */
  sessionCommand(spec: { prompt: string }): string[];
}
