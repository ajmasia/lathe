import type { ReadRequest } from "../guard.ts";

export interface InstallReport {
  /** The agent settings file lathe changed. */
  settings: string;
  /** Where the settings were copied before the change, or undefined when nothing changed. */
  backup?: string;
  changed: boolean;
  /** lathe's skills as installed for the agent, at user level; on uninstall, the copies left because the user changed them. */
  skills?: string[];
  /** Where copies of skills the user had changed were saved before install replaced them. */
  skillBackups?: string[];
}

export interface Status {
  ok: boolean;
  detail: string;
}

/** A tool call as the read hook sees it: what it would read, and from where. */
export interface HookEvent {
  request: ReadRequest;
  cwd: string;
  /** The files the call would write, when it is a file tool that writes. */
  writes?: string[];
}

/** What a hook of the agent says of its session: a call about to run, asking for permission or waiting at the prompt, or a turn. */
export interface CallEvent {
  cwd?: string;
  /** The subagent that makes it; none for the session's main thread. */
  agent?: string;
  /** What names the call in the transcript, when the agent gives it. */
  id?: string;
  /** What it does, on one line: untrusted text, to show only. */
  call?: string;
  /** With a prompt that waits: the agent's own words. */
  message?: string;
  /** The file that agent writes its calls in. */
  transcript?: string;
}

/** The answer the agent expects from a hook. */
export interface HookAnswer {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** What a judge run left: its last answer, and each command it ran with the output it got. */
export interface JudgeRun {
  answer: string;
  /** `refused`: the agent's permissions stopped it, so it never ran. */
  commands: { command: string; output: string; refused?: boolean }[];
}

/** The thin boundary between lathe and one agent (ADR 0009). Only adapters name an agent's tools or files. */
export interface AgentAdapter {
  name: string;
  capabilities: { hooks: boolean; subagent: boolean; otherModel: boolean; session: boolean };
  /** The lines the agent adds to say it wrote something: lathe's pull requests carry none. */
  attribution: RegExp;
  /** The agent's own credential files, absolute or home-relative: the read hook denies them too. */
  credentialFiles: string[];
  /**
   * The names of the folders the agent's own run may leave in a checkout, at any depth (its sandbox's
   * scratch folder): removed after a subagent run when the run created them (#49).
   */
  runLeftovers: string[];
  /**
   * The names, inside one of `runLeftovers`, that are only the sandbox's scratch: anything else a run
   * put in a folder it created counts as a write, even though the folder is removed (#95).
   */
  runScratch: string[];
  /** Globs of the agent's own instruction files: never documentation, so a change to them gets a review lens (#137). */
  instructionFiles: string[];
  /**
   * The agent's own file of project instructions, when it does not read `AGENTS.md` by itself: where it goes, its text that
   * only imports `AGENTS.md`, and the other paths the agent reads the same instructions from (#343).
   */
  projectInstructions?: { file: string; text: string; also: string[] };
  /**
   * `hookBin`: the lth entry point the read hook runs, a stable copy (#111); this checkout's own when not given.
   * `compactWindow`: the tokens the agent compacts at (#241); unset, lathe's own value goes and the user's comes back.
   */
  install(options?: { hookBin?: string; compactWindow?: number }): InstallReport;
  uninstall(): InstallReport;
  /** Whether the read hook is installed and will run (an organisation, or the repo of `cwd`, may turn hooks off). */
  hookStatus(cwd?: string): Status;
  /** Whether the installed hook refuses what the git guard does (ADR 0029), asked to the hook itself, in a repo with a config: an older copy has none. */
  gitGuardStatus(cwd: string): Status;
  /** Whether the installed session-start hook (#221) runs (hooks on, for the repo of `cwd`) and answers outside any task. */
  sessionStartStatus(cwd?: string): Status;
  /** The folder a session starts in, and whether it starts a new context (anything but a resumed conversation). */
  sessionStartEvent(input: unknown): { cwd?: string; fresh: boolean; session?: string };
  /** A compaction about to start (#242): where, whether automatic, the context's size and the session; throws on input it cannot read. */
  compactEvent(input: unknown): { cwd: string; auto: boolean; tokens?: number; session?: string };
  /** How the compaction hook holds a compaction, saying `message`. */
  holdAnswer(message: string): { code: number; stdout?: string; stderr?: string };
  /** A turn about to end, and whether a stop hook already kept it going. */
  stopEvent(input: unknown): { cwd?: string; session?: string; active: boolean };
  /** The stop hook's answer that keeps the turn going, telling the agent `reason`. */
  stopAnswer(reason: string): string;
  /** Whether the compaction hooks are installed and hooks run, for the repo of `cwd`, and `window` is in the agent's settings. */
  compactStatus(cwd?: string, window?: number): Status;
  /** The session-start hook's answer that adds `context` to the session's context. */
  sessionStartAnswer(context: string): string;
  /** A turn about to start: where, and the message that starts it, empty when the agent gives none. */
  promptEvent(input: unknown): { cwd?: string; prompt: string };
  /** The answer of the hook a prompt runs that adds `context` to the turn it starts. */
  promptAnswer(context: string): string;
  /** A call as any of the agent's hooks on it gives it; what the input lacks is left out. */
  callEvent(input: unknown): CallEvent;
  /** The hook's input for a harmless call that reads `file` in `cwd`: what checks a copy of lathe loads (#111). */
  hookProbe(cwd: string, file: string): string;
  /** Whether a network sandbox contains the agent (in the repo of `cwd`, when given). */
  sandboxStatus(cwd?: string): Status;
  /** Whether the agent has another harness enabled whose skills cover lathe's steps (#296). */
  overlapStatus(): Status;
  /** The agent's hook input as a read request; throws on input it cannot read. */
  hookEvent(input: unknown): HookEvent;
  allow(): HookAnswer;
  deny(reason: string): HookAnswer;
  /** Lets the call through with a warning the user sees. */
  warn(message: string): HookAnswer;
  /**
   * The command that starts a clean-context subagent with only these tools: `system` replaces the
   * agent's own instructions, the task comes on stdin, the answer on stdout, and nothing is kept.
   */
  subagentCommand(spec: { system: string; tools: string[]; model?: string }): string[];
  /**
   * The command that starts the judge (ADR 0012): a clean-context subagent that may read the repo and
   * run only these test commands, contained by the agent's sandbox, with its tool calls in its output.
   */
  judgeCommand(spec: { system: string; tests: string[]; model?: string }): string[];
  /** The judge's final answer and the commands it ran, with their output, from what its command printed. */
  judgeRun(stdout: string): JudgeRun;
  /**
   * The first message of a task's session (ADR 0018): it resumes the task, builds it with lathe's build
   * skill, and says no one is attached, so it asks nothing and hands over as the skill says (#121). With `port`, it
   * names the task's own, for a session whose environment lathe does not set.
   */
  taskPrompt(issue: string, port?: number): string;
  /**
   * The brief a subagent of the orchestrating session builds a task with, in its worktree (ADR 0019):
   * where it works, how to run lth and git there, the build skill, ask nothing, hand back a status,
   * leave no process running.
   */
  subagentBrief(spec: { issue: string; worktree: string; lth: string; port?: number }): string;
  /**
   * The agent session process `pid` was started from, or lth's own without a pid: what a subagent leaves
   * carries it, even once orphaned (ADR 0019). Nothing for a process no agent session started.
   */
  agentSession(pid?: number): string | undefined;
  /** The command that starts an interactive session with a first message, and a permission mode for a task's session. */
  sessionCommand(spec: { prompt: string; permissions?: string }): string[];
  /** Whether a session left a conversation in `folder` that a new one can continue (ADR 0018). */
  canContinue(folder: string): boolean;
  /**
   * The command that runs a session with no one attached, to its end, with this first message and
   * permission mode (ADR 0018); with `resume`, continuing the last conversation in its folder.
   */
  backgroundCommand(spec: { prompt: string; permissions: string; resume?: boolean }): string[];
}
