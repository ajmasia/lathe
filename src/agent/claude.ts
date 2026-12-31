import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, parse } from "node:path";
import { LthError } from "../output.ts";
import { stateHome } from "../paths.ts";
import type { AgentAdapter, HookAnswer, HookEvent, InstallReport, JudgeRun, Status } from "./adapter.ts";
import type { ReadRequest } from "../guard.ts";
import { installSkills, uninstallSkills } from "./claude-skills.ts";
import { compactEventOf, withWindow } from "./claude-compact.ts";
import { pluginOverlap } from "./claude-plugins.ts";
import { promptEvents } from "./claude-prompt.ts";

type Json = Record<string, unknown>;

interface HookEntry {
  matcher?: string;
  hooks?: { type?: string; command?: string; timeout?: number; onFailure?: string }[];
}

const MARK = "hook pre-tool";
/** The session-start hook's own words in its command (#221). */
const START = "hook session-start";
/** The compaction hooks' words (#242). */
const COMPACT = "hook pre-compact";
const STOP = "hook stop";
/** The words of the hook that says a turn starts (#237). */
const PROMPT = "hook prompt-submit";
/** The words of the hook that notes the calls the read hook does not judge (#328). */
const CALL = "hook tool-call";
/** The words of the hooks that say a permission prompt waits (#328). */
const ASK = "hook permission-request";
const NOTIFY = "hook notification";
const MATCHER = "Read|NotebookRead|Edit|MultiEdit|Write|NotebookEdit|Grep|Glob|Bash|Monitor|PowerShell";
const bin = join(import.meta.dirname, "..", "..", "bin", "lth.js");
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

const home = () => process.env.HOME || homedir();

const accountHome = () => {
  try {
    return userInfo().homedir;
  } catch {
    return "";
  }
};

const configDir = () => process.env.CLAUDE_CONFIG_DIR || join(home(), ".claude");
const settingsFile = () => join(configDir(), "settings.json");

function readJson(file: string): Json | undefined {
  if (!existsSync(file)) return undefined;

  const value: unknown = JSON.parse(readFileSync(file, "utf8"));

  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new LthError(`${file} is not a JSON object`, "fix the file, then run lth again");
  }

  return value as Json;
}

function readSettings(): { text?: string; json: Json } {
  const file = settingsFile();

  try {
    return existsSync(file) ? { text: readFileSync(file, "utf8"), json: readJson(file)! } : { json: {} };
  } catch (e) {
    if (e instanceof LthError) throw e;

    throw new LthError(`cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`, "fix the file, then run lth again");
  }
}

/** Writes the settings atomically; a symlinked file is written through to its target (a dotfiles link stays a link). */
function writeSettings(json: Json): void {
  const file = settingsFile();

  mkdirSync(dirname(file), { recursive: true });

  const target = existsSync(file) && lstatSync(file).isSymbolicLink() ? realpathSync(file) : file;
  const tmp = `${target}.${process.pid}.tmp`;

  writeFileSync(tmp, JSON.stringify(json, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, target);
}

/** A copy of the settings as they are now (or a note that there were none), mode 600, before any change. */
function backup(text: string | undefined, name?: string): string {
  const dir = join(stateHome(), "lth", "backups", "claude", new Date().toISOString().replaceAll(":", "-"));

  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const file = join(dir, name ?? (text === undefined ? "settings.json.absent" : "settings.json"));

  writeFileSync(file, text ?? "", { mode: 0o600 });

  return file;
}

/** Lists the settings files lathe created, one per line, so uninstalling removes each again when nothing else is left in it. */
const createdMark = () => join(stateHome(), "lth", "claude-created-settings");

function created(): string[] {
  try {
    return readFileSync(createdMark(), "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function setCreated(files: string[]): void {
  if (files.length === 0) return rmSync(createdMark(), { force: true });

  mkdirSync(dirname(createdMark()), { recursive: true, mode: 0o700 });
  writeFileSync(createdMark(), files.join("\n") + "\n", { mode: 0o600 });
}

const isOurs = (entry: HookEntry) => entry.hooks?.some((h) => h.command?.includes(MARK)) ?? false;
const isOurStart = (entry: HookEntry) => entry.hooks?.some((h) => h.command?.includes(START)) ?? false;

type Event = "PreToolUse" | "SessionStart" | "PreCompact" | "Stop" | "UserPromptSubmit" | "PermissionRequest" | "Notification";

/** Each hook event lathe installs, by the words its command carries. */
const OURS: Record<Event, string[]> = {
  PreToolUse: [MARK, CALL],
  SessionStart: [START],
  PreCompact: [COMPACT],
  Stop: [STOP],
  UserPromptSubmit: [PROMPT],
  PermissionRequest: [ASK],
  Notification: [NOTIFY],
};

/** lathe's own entry for `event`: a command that runs lathe's entry point with that hook, never another tool's. */
const ourEntry = (event: Event) => (entry: HookEntry) =>
  entry.hooks?.some(({ command = "" }) => /lth\.js'? /.test(command) && OURS[event].some((words) => command.endsWith(` ${words}`))) ??
  false;

function entriesOf(json: Json, event: Event): HookEntry[] {
  const list = (json.hooks as Json | undefined)?.[event];

  return Array.isArray(list) ? (list as HookEntry[]) : [];
}

const preToolEntries = (json: Json) => entriesOf(json, "PreToolUse");

function withoutOurs(json: Json): Json {
  const hooks = { ...((json.hooks as Json | undefined) ?? {}) };

  for (const event of Object.keys(OURS) as Event[]) {
    const kept = entriesOf(json, event).filter((e) => !ourEntry(event)(e));

    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }

  const out = { ...json, hooks };

  if (Object.keys(hooks).length === 0) delete (out as Json).hooks;

  return out;
}

/** The repo's own settings files, shared then local, from the nearest folder up from `cwd` that holds `.git`. */
function projectSettings(cwd: string | undefined): { file: string; json: Json }[] {
  if (!cwd) return [];

  let dir = cwd;

  while (!existsSync(join(dir, ".git"))) {
    if (dir === parse(dir).root) return [];

    dir = dirname(dir);
  }

  const out: { file: string; json: Json }[] = [];

  for (const name of ["settings.json", "settings.local.json"]) {
    const file = join(dir, ".claude", name);

    try {
      const json = readJson(file);

      if (json) out.push({ file, json });
    } catch {
      // A broken project file is Claude Code's to report.
    }
  }

  return out;
}

/** Where Claude Code reads the organisation's managed settings on each system. */
export function managedSettingsFiles(platform: NodeJS.Platform = process.platform): string[] {
  switch (platform) {
    case "darwin":
      return ["/Library/Application Support/ClaudeCode/managed-settings.json"];

    case "win32":
      return ["C:\\Program Files\\ClaudeCode\\managed-settings.json", "C:\\ProgramData\\ClaudeCode\\managed-settings.json"];

    default:
      return ["/etc/claude-code/managed-settings.json"];
  }
}

/** The first of the managed files that sets `key` to true, or undefined. */
function managedSays(key: string): string | undefined {
  for (const file of [...managedSettingsFiles(), join(configDir(), "remote-settings.json")]) {
    try {
      if (readJson(file)?.[key] === true) return file;
    } catch {
      // An unreadable managed file says nothing either way.
    }
  }

  return undefined;
}

const unquote = (s: string) => s.replaceAll("'\\''", "'");

/** Whether the Node and the lth an installed hook command names are still there. */
function commandCanStart(command: string): boolean {
  const parts = /^'((?:[^']|'\\'')*)' '((?:[^']|'\\'')*)' /.exec(command);

  return parts !== null && existsSync(unquote(parts[1]!)) && existsSync(unquote(parts[2]!));
}

const str = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value === "") throw new LthError(`hook input without ${what}`, "this is a bug in lth");

  return value;
};

const optional = (value: unknown, what: string): string | undefined => (value === undefined ? undefined : str(value, what));

/** A tool that may run a shell command: judged like Bash when it does, passed when it does not (a WebSocket Monitor). */
const shellCommand = (value: unknown): ReadRequest => {
  const command = optional(value, "command");

  return command ? { kind: "command", command } : { kind: "none" };
};

/** The tools that write a file, by the argument that names it. */
const WRITERS: Record<string, string> = { Edit: "file_path", MultiEdit: "file_path", Write: "file_path", NotebookEdit: "notebook_path" };

/** The command that runs lathe's read hook, as the agent's settings name it. */
const hookCommand = (entry: string = bin, kind: string = MARK) => `${quote(process.execPath)} ${quote(entry)} ${kind}`;

/** Claude Code's own words when it did not run a command: a permission it lacked, or a hook that denied it. */
const REFUSAL =
  /^(This (Bash )?command (contains multiple operations\. The following part )?requires approval|This command requires approval|Permission to use \S+ .*has been denied|PreToolUse:\S+ hook error|Claude requested permissions to use \S+, but you haven't granted it yet)/;

/** A tool result's text: a plain string, or the text parts of a list. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;

  if (!Array.isArray(content)) return "";

  return content.map((c) => (typeof (c as Json).text === "string" ? (c as Json).text : "")).join("\n");
}

/** Why hooks would not run though installed: turned off in the user's, the repo's or the organisation's settings. */
function hooksOff(json: Json, cwd?: string): Status | undefined {
  if (json.disableAllHooks === true)
    return { ok: false, detail: `installed, but disableAllHooks in ${settingsFile()} turns every hook off` };

  const project = projectSettings(cwd).find((p) => p.json.disableAllHooks === true);

  if (project) return { ok: false, detail: `installed, but disableAllHooks in ${project.file} turns every hook off` };

  if (managedSays("disableAllHooks"))
    return { ok: false, detail: "installed, but the organisation's managed settings turn every hook off" };

  if (managedSays("allowManagedHooksOnly"))
    return { ok: false, detail: "installed, but the organisation's managed settings run only their own hooks" };

  return undefined;
}

export const claude: AgentAdapter = {
  name: "claude",
  capabilities: { hooks: true, subagent: true, otherModel: true, session: true },
  attribution: /generated with \[?claude|🤖 generated/i,
  // Claude Code's sandbox writes .claude/.cc-writes/ in the folder a command runs in (any depth).
  runLeftovers: [".claude"],
  runScratch: [".cc-writes"],
  // What Claude Code reads as its instructions, at any depth: its memory files and its project folder.
  instructionFiles: ["**/CLAUDE.md", "**/CLAUDE.local.md", "**/.claude/**"],
  projectInstructions: { file: "CLAUDE.md", text: "@AGENTS.md\n", also: [".claude/CLAUDE.md"] },
  /** In `HOME` and in the account's home from the user database, and under `CLAUDE_CONFIG_DIR`. */
  get credentialFiles() {
    const homes = [...new Set([home(), accountHome()].filter(Boolean))];
    const dirs = [...new Set([...homes.map((h) => join(h, ".claude")), configDir()])];

    return [
      ...homes.map((h) => join(h, ".claude.json")),
      ...dirs.flatMap((dir) => [join(dir, ".credentials.json"), join(dir, ".claude.json")]),
    ];
  },

  install(options?: { hookBin?: string; compactWindow?: number }): InstallReport {
    // Read first: a settings file lathe cannot read stops the install before anything changes.
    const { text, json } = readSettings();
    const skills = installSkills(configDir(), backup);
    const saved = skills.backups.length > 0 ? { skillBackups: skills.backups } : {};
    const command = hookCommand(options?.hookBin);
    const entry: HookEntry = { matcher: MATCHER, hooks: [{ type: "command", command, timeout: 10, onFailure: "block" }] };
    // Every start (new, resumed, cleared, compacted): no matcher. It fails open, so no onFailure block.
    const start: HookEntry = { hooks: [{ type: "command", command: hookCommand(options?.hookBin, START), timeout: 10 }] };
    const window = withWindow(settingsFile(), withoutOurs(json), options?.compactWindow);
    const next = window.settings;

    // Only automatic compactions are held; these hooks fail open.
    const hook = (kind: string) => [{ type: "command", command: hookCommand(options?.hookBin, kind), timeout: 10 }];

    next.hooks = {
      ...((next.hooks as Json | undefined) ?? {}),
      PreToolUse: [...preToolEntries(next), { matcher: `^(?!(${MATCHER})$)`, hooks: hook(CALL) }, entry],
      SessionStart: [...entriesOf(next, "SessionStart"), start],
      PreCompact: [...entriesOf(next, "PreCompact"), { matcher: "auto", hooks: hook(COMPACT) }],
      Stop: [...entriesOf(next, "Stop"), { hooks: hook(STOP) }],
      UserPromptSubmit: [...entriesOf(next, "UserPromptSubmit"), { hooks: hook(PROMPT) }],
      PermissionRequest: [...entriesOf(next, "PermissionRequest"), { hooks: hook(ASK) }],
      Notification: [...entriesOf(next, "Notification"), { matcher: "permission_prompt", hooks: hook(NOTIFY) }],
    };

    if (JSON.stringify(next) === JSON.stringify(json)) {
      window.save();

      return { settings: settingsFile(), changed: skills.changed, skills: skills.files, ...saved };
    }

    const backedUp = backup(text);

    if (text === undefined) setCreated([...created().filter((f) => f !== settingsFile()), settingsFile()]);

    writeSettings(next);
    window.save();

    return { settings: settingsFile(), backup: backedUp, changed: true, skills: skills.files, ...saved };
  },

  uninstall(): InstallReport {
    const { text, json } = readSettings();
    const skills = uninstallSkills(configDir());
    // Copies the user changed stay; they are named so the user can remove them.
    const kept = skills.files.length > 0 ? { skills: skills.files } : {};

    const window = withWindow(settingsFile(), withoutOurs(json), undefined);
    const next = window.settings;

    if (JSON.stringify(next) === JSON.stringify(json)) {
      window.save();

      return { settings: settingsFile(), changed: skills.changed, ...kept };
    }

    const saved = backup(text);

    const ours = created().includes(settingsFile());

    if (Object.keys(next).length === 0 && ours) rmSync(settingsFile());
    else writeSettings(next);

    window.save();

    if (ours) setCreated(created().filter((f) => f !== settingsFile()));

    return { settings: settingsFile(), backup: saved, changed: true, ...kept };
  },

  sessionStartStatus(cwd?: string): Status {
    let json: Json;

    try {
      json = readSettings().json;
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }

    const hook = entriesOf(json, "SessionStart")
      .find(isOurStart)
      ?.hooks?.find((h) => h.command?.includes(START));

    if (!hook?.command) return { ok: false, detail: "the session-start hook is not installed: run lth install" };

    const off = hooksOff(json, cwd);

    if (off) return off;

    // Asked outside any task: in one it would read, and mark read, the task's inbox.
    const outside = tmpdir();
    const input = JSON.stringify({ hook_event_name: "SessionStart", source: "startup", cwd: outside });
    const r = spawnSync(hook.command, { shell: true, cwd: outside, input, timeout: 10_000, encoding: "utf8" });

    if (r.status !== 0) return { ok: false, detail: "the session-start hook does not answer: run lth install again" };

    return { ok: true, detail: "a session starting in a task's checkout is told its state, criteria and next step" };
  },

  sessionStartEvent(input: unknown): { cwd?: string; fresh: boolean; session?: string } {
    const json = (input ?? {}) as Json;
    const cwd = typeof json.cwd === "string" && json.cwd !== "" ? json.cwd : undefined;

    return {
      ...(cwd ? { cwd } : {}),
      // Every start but a resumed conversation begins a new context: no compaction is held in it.
      fresh: json.source !== "resume",
      ...(typeof json.session_id === "string" ? { session: json.session_id } : {}),
    };
  },

  compactEvent(input: unknown) {
    return compactEventOf(input);
  },

  holdAnswer(message: string) {
    // Exit 2 blocks the compaction; its stderr reaches the user on a manual one.
    return { code: 2, stderr: message };
  },

  stopEvent(input: unknown): { cwd?: string; session?: string; active: boolean } {
    const json = (input ?? {}) as Json;

    return {
      ...(typeof json.cwd === "string" && json.cwd !== "" ? { cwd: json.cwd } : {}),
      ...(typeof json.session_id === "string" ? { session: json.session_id } : {}),
      active: json.stop_hook_active === true,
    };
  },

  stopAnswer(reason: string): string {
    return JSON.stringify({ decision: "block", reason });
  },

  compactStatus(cwd?: string, window?: number): Status {
    let json: Json;

    try {
      json = readSettings().json;
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }

    const commands = (["PreCompact", "Stop"] as const).map(
      (event) =>
        entriesOf(json, event)
          .find(ourEntry(event))
          ?.hooks?.find((h) => h.command?.endsWith(` ${OURS[event][0]}`))?.command,
    );

    if (commands.some((c) => c === undefined)) return { ok: false, detail: "the compaction hooks are not installed: run lth install" };

    if (!commands.every((c) => commandCanStart(c!)))
      return { ok: false, detail: "the compaction hooks name a Node or an lth that is gone: run lth install again" };

    if (window !== undefined && json.autoCompactWindow !== window)
      return { ok: false, detail: `compact.window ${window} is not in ${settingsFile()} yet: run lth install` };

    return hooksOff(json, cwd) ?? { ok: true, detail: "installed" };
  },

  sessionStartAnswer(context: string): string {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } });
  },

  ...promptEvents,

  hookProbe(cwd: string, file: string): string {
    return JSON.stringify({ hook_event_name: "PreToolUse", cwd, tool_name: "Read", tool_input: { file_path: file } });
  },

  hookStatus(cwd?: string): Status {
    let json: Json;

    try {
      json = readSettings().json;
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }

    const ours = preToolEntries(json).find(isOurs);

    if (!ours) return { ok: false, detail: "the read hook is not installed: run lth install" };

    if (!ours.hooks?.every((h) => !h.command?.includes(MARK) || h.onFailure === "block")) {
      return { ok: false, detail: "the read hook is installed without onFailure block: run lth install again" };
    }

    if (ours.matcher !== MATCHER) {
      return { ok: false, detail: "the read hook is installed for fewer tools than this lth guards: run lth install again" };
    }

    if (!ours.hooks?.every((h) => !h.command?.includes(MARK) || commandCanStart(h.command))) {
      return {
        ok: false,
        detail: "the read hook's command names a Node or an lth that is gone, so every guarded call is blocked: run lth install again",
      };
    }

    return hooksOff(json, cwd) ?? { ok: true, detail: `installed in ${settingsFile()}` };
  },

  gitGuardStatus(cwd: string): Status {
    const installed = claude.hookStatus(cwd);

    if (!installed.ok) return installed;

    const hook = preToolEntries(readSettings().json)
      .find(isOurs)!
      .hooks!.find((h) => h.command?.includes(MARK))!;

    /** What the hook exits with when the agent is about to run `command`, which is never run. */
    const answers = (command: string) => {
      const input = JSON.stringify({ hook_event_name: "PreToolUse", cwd, tool_name: "Bash", tool_input: { command } });

      return spawnSync(hook.command!, { shell: true, cwd, input, timeout: 10_000 }).status;
    };

    // A hook that fails refuses everything: that is not the guard at work.
    if (answers("git status") !== 0) return { ok: false, detail: "the installed hook refuses every command: run lth install again" };

    if (answers("gh pr merge 1") !== 2)
      return { ok: false, detail: "the installed hook runs a copy of lathe without the git guard: run lth install again" };

    return {
      ok: true,
      detail: "the installed hook refuses a commit or push on the base branch, a force push, a merge and git add --force",
    };
  },

  sandboxStatus(cwd?: string): Status {
    let user: Json = {};

    try {
      user = readSettings().json;
    } catch {
      // Unreadable user settings enable nothing.
    }

    let enabled: unknown;

    for (const json of [user, ...projectSettings(cwd).map((p) => p.json)]) {
      const value = (json.sandbox as Json | undefined)?.enabled;

      if (value !== undefined) enabled = value;
    }

    return enabled === true
      ? { ok: true, detail: "Claude Code's sandbox is enabled" }
      : { ok: false, detail: "no network sandbox: what is already in the agent's context could still leave" };
  },

  overlapStatus: () => pluginOverlap(() => readSettings().json),

  hookEvent(input: unknown): HookEvent {
    if (input === null || typeof input !== "object") throw new LthError("hook input is not an object", "this is a bug in lth");

    const event = input as Json;
    const cwd = str(event.cwd, "cwd");
    const tool = str(event.tool_name, "tool_name");
    const args = event.tool_input;

    if (args === null || typeof args !== "object") throw new LthError(`hook input for ${tool} without tool_input`, "this is a bug in lth");

    const a = args as Json;
    const writer = WRITERS[tool];

    // A tool that writes is judged as a read of the same file, and its file is named as written.
    if (writer) {
      const path = str(a[writer], writer);

      return { cwd, request: { kind: "paths", paths: [path] }, writes: [path] };
    }

    switch (tool) {
      case "Read":
        return { cwd, request: { kind: "paths", paths: [str(a.file_path, "file_path")] } };

      case "NotebookRead":
        return { cwd, request: { kind: "paths", paths: [str(a.notebook_path, "notebook_path")] } };

      case "Grep": {
        const path = optional(a.path, "path");
        const glob = optional(a.glob, "glob");

        return { cwd, request: { kind: "patterns", base: path, paths: path ? [path] : [], patterns: glob ? [glob] : [] } };
      }

      case "Glob": {
        const path = optional(a.path, "path");

        return { cwd, request: { kind: "patterns", base: path, paths: path ? [path] : [], patterns: [str(a.pattern, "pattern")] } };
      }

      case "Bash":
        return { cwd, request: { kind: "command", command: str(a.command, "command") } };

      case "Monitor":
      case "PowerShell":
        return { cwd, request: shellCommand(a.command) };

      default:
        return { cwd, request: { kind: "none" } };
    }
  },

  allow(): HookAnswer {
    return { stdout: "", stderr: "", exitCode: 0 };
  },

  deny(reason: string): HookAnswer {
    const output = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };

    return { stdout: JSON.stringify(output) + "\n", stderr: reason + "\n", exitCode: 2 };
  },

  warn(message: string): HookAnswer {
    return { stdout: JSON.stringify({ systemMessage: message }) + "\n", stderr: message + "\n", exitCode: 0 };
  },

  subagentCommand({ system, tools, model }) {
    const list = tools.join(",");

    // `--opt=value` keeps a value that starts with a dash a value. Safe mode keeps the user's own
    // instructions, memory, hooks and plugins out (not the login); no MCP server and no session kept.
    return [
      "claude",
      "-p",
      "--safe-mode",
      `--system-prompt=${system}`,
      `--tools=${list}`,
      ...(tools.length > 0 ? [`--allowedTools=${list}`] : []),
      "--strict-mcp-config",
      "--no-session-persistence",
      ...(model ? [`--model=${model}`] : []),
    ];
  },

  judgeCommand({ system, tests, model }) {
    const allowed = ["Read", "Grep", "Glob", ...tests.map((t) => `Bash(${t}:*)`)];
    // The sandbox keeps the judge's commands off the network and their writes inside the folder, and
    // lets them run without asking: where an organisation allows only its own permission rules, the
    // rules below are ignored and nothing else would run the tests. A command the sandbox cannot
    // contain is refused, not run outside it. lth checks the checkout did not change (ADR 0012).
    // No user, project or local settings (their hooks, plugins and rules stay out), but lathe's read
    // hook, given here: safe mode would turn it off, and the judge has tools that read (ADR 0003).
    const hook: HookEntry = { matcher: MATCHER, hooks: [{ type: "command", command: hookCommand(), timeout: 10, onFailure: "block" }] };
    const settings = {
      sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false },
      hooks: { PreToolUse: [hook] },
    };

    return [
      "claude",
      "-p",
      "--setting-sources=",
      `--system-prompt=${system}`,
      `--tools=Read,Grep,Glob${tests.length > 0 ? ",Bash" : ""}`,
      // One argument per rule: the CLI splits a single value at spaces, so `Bash(npm test:*)` would break.
      "--allowedTools",
      ...allowed,
      `--settings=${JSON.stringify(settings)}`,
      "--strict-mcp-config",
      "--no-session-persistence",
      "--output-format=stream-json",
      "--verbose",
      ...(model ? [`--model=${model}`] : []),
    ];
  },

  judgeRun(stdout) {
    const calls = new Map<string, string>();
    const commands: JudgeRun["commands"] = [];
    let answer = "";

    for (const line of stdout.split("\n")) {
      let event: Json;

      try {
        event = JSON.parse(line) as Json;
      } catch {
        continue;
      }

      const content = ((event.message as Json | undefined)?.content ?? []) as Json[];

      if (event.type === "result" && typeof event.result === "string") answer = event.result;

      if (!Array.isArray(content)) continue;

      for (const part of content) {
        const input = part.input as Json | undefined;

        if (part.type === "tool_use" && part.name === "Bash" && typeof input?.command === "string") {
          calls.set(String(part.id), input.command);
        }

        if (part.type === "tool_result" && calls.has(String(part.tool_use_id))) {
          const output = resultText(part.content);
          // A command the permission rules stopped never ran: its "output" is Claude Code's refusal.
          const refused = part.is_error === true && REFUSAL.test(output.trim());

          commands.push({ command: calls.get(String(part.tool_use_id))!, output, ...(refused ? { refused } : {}) });
        }
      }
    }

    return { answer, commands };
  },

  taskPrompt(issue, port) {
    return (
      `Run \`lth resume ${issue}\`, then build the task with the lth-build skill. ` +
      "No one is attached to this session: ask nothing, and hand over as the skill says." +
      (port ? ` The task's own port is ${port}: run its server and its tests with PORT=${port}.` : "")
    );
  },

  agentSession(pid) {
    // Claude Code gives every command it runs CLAUDE_PID, its own process; a process keeps it even once
    // orphaned. Read from /proc for another process (Linux), from lth's own environment otherwise.
    if (pid === undefined) return process.env.CLAUDE_PID || undefined;

    try {
      const entry = readFileSync(`/proc/${pid}/environ`, "utf8")
        .split("\0")
        .find((e) => e.startsWith("CLAUDE_PID="));

      return entry ? entry.slice("CLAUDE_PID=".length) || undefined : undefined;
    } catch {
      return undefined;
    }
  },

  subagentBrief({ issue, worktree, lth, port }) {
    // Quoted for the shell: a worktree under a folder with a space or a shell character still works.
    const at = `'${worktree.replaceAll("'", "'\\''")}'`;

    return [
      `You build lathe task #${issue} to built, in its own git worktree, then hand back. You are a subagent of the orchestrating session: no one is attached to you, so never ask anything. The orchestrating session talks to the user and does everything that publishes.`,
      "",
      "## Where you work",
      `- The task's worktree, your only working folder: ${worktree}`,
      `- Your shell does not stay there: start every shell command with \`cd ${at} && ${port ? `PORT=${port} ` : ""}\`, and give the file tools absolute paths inside it.`,
      ...(port
        ? [`- The task's own port is ${port}: tasks built in parallel each have theirs, so a server or a test binds no other.`]
        : []),
      `- Run git as \`git -C ${at} ...\`: your own folder is the repo's main checkout, and a commit there lands on the wrong branch.`,
      `- Run lathe as \`${lth}\` from inside the worktree; it finds the task from the folder.`,
      "- Never push, open a pull request, or comment on or edit an issue: lathe refuses them here.",
      "",
      "## The task",
      `Run \`${lth} resume ${issue}\`, then build the task with the lth-build skill, sections 1 to 5: you are a task session. Tests first, evidence per criterion, then the review lenses \`${lth} review ${issue}\` names for the change's risk tier, and the judge.`,
      "",
      "## When you stop",
      "- Leave no process of your own running: wait for or stop anything you started in the background.",
      `- Built: write \`## Summary\` and \`## Pull request\` in the work file as the skill says, run \`${lth} work report ${issue}\`, and finish.`,
      `- A doubt the work can go on from, with a proposal easy to change later: write it in the work file's \`## Decisions\` as \`- [queue] <the doubt> — Proposal: <what you do>\` and go on with your proposal; the user answers it later, and lathe records it: never mark a \`[queue]\` line answered yourself. A different answer sent back later finds the task back in building: change the work, then the lenses of its tier, the judge and the report again.`,
      "- A doubt whose proposal is costly to undo or that stops the work, a decision a review raises, or the task blocked: write it in `## Decisions` as a `[blocking]` line with your proposal, and finish.",
      "- Finish with a short message: STATUS (BUILT, DECISION or BLOCKED), the HEAD commit, the judge's verdict per criterion, each lens's last round and findings, and any decision.",
    ].join("\n");
  },

  sessionCommand({ prompt, permissions }) {
    return ["claude", ...(permissions ? ["--permission-mode", permissions] : []), "--", prompt];
  },

  canContinue(folder) {
    // Claude Code keeps a folder's conversations in its projects folder, named by the path with every other character a dash.
    const config = process.env.CLAUDE_CONFIG_DIR || join(home(), ".claude");
    // Named after the session's cwd as the system gives it: symlinks resolved.
    let real = folder;

    try {
      real = realpathSync(folder);
    } catch {
      // A folder that is gone holds no conversation to continue either.
    }

    const projects = join(config, "projects", real.replace(/[^A-Za-z0-9]/g, "-"));

    try {
      return readdirSync(projects).some((f) => f.endsWith(".jsonl"));
    } catch {
      return false;
    }
  },

  backgroundCommand({ prompt, permissions, resume }) {
    return ["claude", "-p", ...(resume ? ["--continue"] : []), "--permission-mode", permissions, "--", prompt];
  },
};
